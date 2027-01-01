import {mkdir} from "node:fs/promises"
import path from "node:path"
import {BlobStore, ContentCondition} from "@/manager/blob-store"
import {noteDamage} from "@/manager/damaged-audio"
import {ManagerError} from "@/manager/errors"
import {FreeBytes, probeBlockSharing} from "@/manager/file-cloner"
import {errorCode, mapLimited} from "@/manager/files"
import {listFolder, locate, scanFolder} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {partOf, recordsHere} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {findWaiting, Unfollowed} from "@/manager/library-status"
import {findMisshown} from "@/manager/merge/show"
import {loadMachine} from "@/manager/machine-file"
import {followedIn} from "@/manager/skipped-files"
import {loadPeers} from "@/manager/sync/peers"
import {ArchivesWord, wordOfArchives} from "@/manager/sync/sharing"
import {CommandRunner} from "@/manager/process"
import {ChangeId, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {hashIfReadable, hiddenBy} from "@/manager/unreadable"

export interface CheckReport {
    /**
     * Nothing is missing, damaged or unreadable, the journal has no problems, and copies still share their blocks if they
     * did when the library was made. Unrecorded edits, and samples that are absent or waiting, do not count. `oldVersions`
     * count only if `needsEveryVersion`.
     */
    readonly ok: boolean
    /** Whether this machine is to have every version: it is an archive, or no other machine is known that could have them. */
    readonly needsEveryVersion: boolean
    /** What is wrong with the list of known machines, and what to do about it. */
    readonly machines: readonly string[]
    /** What to know of the list of damaged audio, if it could not be read or written. It does not count for `ok`: nothing is lost by it. */
    readonly damagedList: string | null
    /** Contents of live samples that belong on this machine, and that the store lacks. */
    readonly missing: readonly ContentHash[]
    /** Those of `missing` that an archive said at the last sync with it that it has. The next sync that reaches it brings them. */
    readonly awaited: readonly ContentHash[]
    /**
     * Contents that the store lacks and that only older versions or deleted samples need. What only samples have that do not
     * belong on this machine is told of nowhere: it need not be here.
     */
    readonly oldVersions: readonly ContentHash[]
    /** Contents whose stored copy does not match its name or cannot be read. */
    readonly damaged: readonly ContentHash[]
    /** Live samples that belong here whose current content is missing or damaged. */
    readonly affected: readonly LibraryPath[]
    /** Those of `affected` whose audio is `awaited`. */
    readonly toFetch: readonly LibraryPath[]
    /** If anything is missing: what to know of the lists of what archives have, if they cannot be read. What was on one is not `awaited`. */
    readonly archivedLists: readonly string[]
    /** Where the journal has problems, the other findings may be incomplete. */
    readonly journal: readonly string[]
    /** Samples that the library has otherwise than its own history and conflicts would show them. */
    readonly mismatched: readonly LibraryPath[]
    /** Samples whose file differs from what the tool wrote. */
    readonly edited: readonly LibraryPath[]
    /** Live samples that belong here and have no file in the folder. Where the folder cannot be read, nothing is said of them. */
    readonly absent: readonly LibraryPath[]
    /** As in LibraryStatus. */
    readonly waiting: readonly LibraryPath[]
    readonly tooLong: readonly LibraryPath[]
    readonly lastCopies: readonly LibraryPath[]
    /** Files and folders of the sample folder that could not be read, so that nothing is known of them. */
    readonly unreadable: readonly string[]
    /** As measured now. */
    readonly sharesBlocks: boolean
}

export interface CheckDeps {
    readonly layout: Layout
    /** The ID of this machine. */
    readonly machine: string
    readonly journal: Journal
    readonly store: BlobStore
    readonly runner: CommandRunner
    /** Whether copies shared their blocks when the library was made. */
    readonly sharesBlocks: boolean
    readonly freeBytes?: FreeBytes
    /** What the tool last wrote to the folder, worked out without writing anything. */
    readonly readState: (head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>) => Promise<FolderState>
}

const FILES_AT_ONCE = 8
const NO_WORD: ArchivesWord = {confirmed: new Set(), troubles: []}

interface Belonging {
    readonly live: readonly SampleRecord[]
    readonly notHere: ReadonlySet<ContentHash>
}

interface Comparison extends Pick<CheckReport, 'edited' | 'absent' | 'unreadable'> {
    /** Finds the samples that are waiting, once it is known which contents the store lacks. */
    readonly waitingWithout: (bad: ReadonlySet<ContentHash>) => Promise<Unfollowed>
}

/** The hash of a file, null if it cannot be read, or '' if it is gone. */
async function look(file: string): Promise<ContentHash | null> {
    try {
        return await hashIfReadable(file)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return ''
        }
        throw e
    }
}

/** The samples whose file differs from what the tool wrote, and the live samples that have no file. */
async function compare({layout: {folder}, machine, journal, readState}: CheckDeps): Promise<Comparison> {
    const read = async () => {
        const head = await journal.head()
        const records = await journal.records(head)
        return {records, here: recordsHere(await partOf(journal, machine, head, records), records), state: await readState(head, records)}
    }
    const {state, here} = await read()
    const {edited, unjudged, unreadable} = await scanFolder(folder, state, {
        rehashAll: true, hash: look, followed: followedIn(state.entries, here),
    })
    // Reading everything takes long, and the tool may have written some of these files meanwhile.
    const now = await read()
    const listing = await listFolder(folder, followedIn(now.state.entries, now.here))
    const files = locate(listing.files, now.state.entries.keys())
    const live = [...now.records.values()].filter(record => !record.deleted)
    const recorded = new Map(live.map(record => [record.path, record.content.hash]))
    const wanted = [...now.here.values()].map(record => record.path)
    const present = locate(listing.files, wanted)
    const closed = [...unreadable, ...listing.unreadable]
    const isHidden = hiddenBy(closed)
    const absent = wanted.filter(name => !present.has(name) && !isHidden(name)).sort()
    const differs = await mapLimited(edited, FILES_AT_ONCE, async ({path: name}) => {
        const entry = now.state.entries.get(name)
        const file = files.get(name)
        if (!entry || !file) {
            return false
        }
        const hash = await look(path.join(folder, file.name))
        return hash !== '' && hash !== null && hash !== entry.hash && hash !== recorded.get(name)
    })
    const changed = new Set([...edited, ...unjudged].map(({path: name}) => name).concat(
        [...now.state.entries.keys()].filter(name => !files.has(name))))
    return {
        edited: edited.filter((_, index) => differs[index]).map(edit => edit.path).sort(), absent,
        unreadable: [...new Set(closed.map(each => each.path))].sort(),
        waitingWithout: bad => findWaiting(folder, now.here, now.state, changed, async ({hash}) => !bad.has(hash)),
    }
}

/** With a list of machines that cannot be used, nobody knows whether another one has the old versions. */
async function readRole({machine, peers}: Layout): Promise<Pick<CheckReport, 'needsEveryVersion' | 'machines'>> {
    const {archive} = await loadMachine(machine)
    try {
        const known = await loadPeers(peers)
        return {needsEveryVersion: archive || known.length === 0, machines: []}
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'BAD_RECORD') {
            return {needsEveryVersion: true, machines: [e.message]}
        }
        if (e instanceof Error && errorCode(e) !== undefined) {
            return {needsEveryVersion: true, machines: [`Make the list of known machines ${peers} readable: ${e.message}`]}
        }
        throw e
    }
}

/** Compares the library with what its own writes would show. If that cannot be worked out, the reason is a problem. */
async function compareWithWrites(journal: Journal, head: ChangeId): Promise<Pick<CheckReport, 'mismatched' | 'journal'>> {
    const shown = {records: await journal.records(head), conflicts: await journal.conflicts(head)}
    try {
        return {mismatched: findMisshown(shown).map(record => record.path).sort(), journal: []}
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'BAD_RECORD') {
            return {mismatched: [], journal: [e.message]}
        }
        throw e
    }
}

/** The live samples that belong on this machine, and the contents that no sample has which does, live or deleted. */
async function readBelonging({journal, machine}: CheckDeps, head: ChangeId): Promise<Belonging> {
    const records = await journal.records(head)
    const part = await partOf(journal, machine, head, records)
    if (part.rules.length === 0) {
        return {live: part.of(records), notHere: new Set()}
    }
    const [here, others] = [new Set<ContentHash>(), new Set<ContentHash>()]
    for (const [id, {contents, lastPath}] of await journal.samples(head)) {
        const list = part.holds(records.get(id)?.path ?? lastPath) ? here : others
        contents.forEach((_, hash) => list.add(hash))
    }
    return {live: part.of(records), notHere: new Set([...others].filter(hash => !here.has(hash)))}
}

/**
 * Verifies the journal, every content in the history and every file the tool wrote. Takes no lock, since it
 * can run for hours: it verifies what the history holds when it starts. What seems to be missing is judged by what belongs here at the
 * end. Notes which stored audio is damaged.
 */
export async function checkLibrary(deps: CheckDeps): Promise<CheckReport> {
    const {layout, journal, store, runner} = deps
    // First, so that a failure here does not throw away hours of reading. In staging, which the next change
    // sweeps, so that the files of a check that is killed do not stay.
    await mkdir(layout.staging, {recursive: true})
    const sharesBlocks = await probeBlockSharing(runner, layout.staging, deps.freeBytes)
    const problems = await journal.problems()
    /** What cannot be read in a journal with problems is left out of the report, which names those. */
    async function unlessReported<T>(work: () => Promise<T>, nothing: T): Promise<T> {
        try {
            return await work()
        } catch (e) {
            const isUnreadableJournal = e instanceof ManagerError
                && (e.code === 'BAD_RECORD' || e.code === 'COMMAND_FAILED')
            if (isUnreadableJournal && problems.length > 0) {
                return nothing
            }
            throw e
        }
    }

    const head = await journal.head()
    const contents = await unlessReported(async () => [...(await journal.contents()).keys()], [])
    const begun = await unlessReported(() => readBelonging(deps, head), {live: [], notHere: new Set<ContentHash>()})

    const {mismatched, journal: contradictions} = await unlessReported(
        () => compareWithWrites(journal, head), {mismatched: [], journal: []})

    const conditions = (hashes: readonly ContentHash[]): Promise<ContentCondition[]> =>
        mapLimited(hashes, FILES_AT_ONCE, hash => store.condition(hash))
    const first = await conditions(contents)
    const suspects = contents.filter((_, index) => first[index] !== 'sound')
    const {edited, absent, unreadable, waitingWithout} = await unlessReported(() => compare(deps),
        {edited: [], absent: [], unreadable: [], waitingWithout: async () => ({waiting: [], tooLong: [], lastCopies: []})})
    // Once more: a good copy may have come in meanwhile.
    const second = await conditions(suspects)

    const found = (condition: ContentCondition): ContentHash[] =>
        suspects.filter((_, index) => second[index] === condition).sort()
    const damaged = found('damaged')
    // A sync can have let go of audio since the start, or have fetched some. It only lets go of what does not belong here by the head at
    // that moment, so what is gone is judged by a head that is read after it was found gone.
    const [missed, last] = [found('missing'), await journal.head()]
    const {live, notHere} = last === head ? begun : await unlessReported(() => readBelonging(deps, last), begun)
    const isBack = await mapLimited(missed, FILES_AT_ONCE, hash => store.has(hash))
    const lacking = missed.filter((hash, index) => !isBack[index] && !notHere.has(hash))
    // For the next sync, which goes by names and sizes otherwise.
    const damagedList = await noteDamage(layout, store, damaged, {isCheck: true})
    const bad = new Set([...lacking, ...damaged])
    const isLive = new Set(live.map(record => record.content.hash))
    const missing = lacking.filter(hash => isLive.has(hash))
    const oldVersions = lacking.filter(hash => !isLive.has(hash))
    const {needsEveryVersion, machines} = await readRole(layout)
    const {confirmed, troubles} = missing.length === 0 ? NO_WORD : await wordOfArchives(layout, deps.machine)
    const awaited = missing.filter(hash => confirmed.has(hash))
    const isAwaited = new Set(awaited)
    const pathsWith = (some: ReadonlySet<ContentHash>): readonly LibraryPath[] =>
        live.filter(({content}) => some.has(content.hash)).map(({path: name}) => name).sort()
    const wrong = [missing, machines, needsEveryVersion ? oldVersions : [], damaged, unreadable, problems, contradictions, mismatched]
    return {
        ok: wrong.every(found => found.length === 0) && (sharesBlocks || !deps.sharesBlocks),
        needsEveryVersion, machines, damagedList, missing, awaited, oldVersions, damaged, journal: [...problems, ...contradictions], mismatched,
        edited, absent, unreadable, sharesBlocks,
        ...await waitingWithout(bad),
        // What is wrong with the list of machines is told in `machines`.
        affected: pathsWith(bad), toFetch: pathsWith(isAwaited), archivedLists: machines.length > 0 ? [] : troubles,
    }
}
