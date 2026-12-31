/**
 * Stored audio that nothing on this machine needs: which that is, and letting go of it. Nowhere else is stored audio ever deleted.
 * Whatever is in doubt stays.
 */
import {lstat} from "node:fs/promises"
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {errorCode, mapLimited} from "@/manager/files"
import {Part, partOf, RulesSource} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {SampleVersions} from "@/manager/journal/journal-reader"
import {Layout, statsIfAny} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import {ShownSamples} from "@/manager/merge/types"
import type {PendingChanges} from "@/manager/pending-changes"
import {allVersionsOf, neededBy, versionsBy} from "@/manager/sync/needed"
import type {Session} from "@/manager/sync/session"
import {AudioAmount, SyncReport} from "@/manager/sync/types"
import {ChangeId, Content, ContentHash, LibraryPath, SampleId} from "@/manager/types"

const FILES_AT_ONCE = 8
const IN_FOLDER_AT_ONCE = 64

export interface LeavingDeps {
    readonly layout: Pick<Layout, 'machine'>
    /** The ID of this machine. */
    readonly machine: string
    readonly journal: RulesSource & Pick<Journal, 'records' | 'conflicts' | 'samples'>
    readonly store: Pick<BlobStore, 'list' | 'pathOf'>
    readonly peekState: PendingChanges['peekState']
}

/** The library at one change, for whoever has read it already. It never alters, and to read it takes seconds if it is large. */
export interface LibraryAt extends ShownSamples {
    readonly head: ChangeId
    readonly samples: ReadonlyMap<SampleId, SampleVersions>
    /** What of it belongs on this machine. */
    readonly part: Part
}

/** Whether there can be anything of the library that this machine does not need. An archive needs all of it, whatever its rules say. */
export async function holdsAll({layout, machine, journal}: Pick<LeavingDeps, 'layout' | 'machine' | 'journal'>, at: ChangeId): Promise<boolean> {
    return (await loadMachine(layout.machine)).archive || (await journal.writtenRules(machine, at)).rules.length === 0
}

async function readLibrary({machine, journal}: LeavingDeps, head: ChangeId): Promise<LibraryAt> {
    const [records, conflicts, samples] = [await journal.records(head), await journal.conflicts(head), await journal.samples(head)]
    return {head, records, conflicts, samples, part: await partOf(journal, machine, head, records)}
}

/** Whether a file of the store itself has this name. What a link there leads to is not the store's, and may be all that there is of it. */
async function isOwnFile({pathOf}: LeavingDeps['store'], hash: ContentHash): Promise<boolean> {
    const file = pathOf(hash)
    const [folder, found] = [await statsIfAny(lstat, path.dirname(file)), await statsIfAny(lstat, file)]
    return folder !== null && folder.isDirectory() && found !== null && found.isFile()
}

/**
 * Stored contents that the history knows and nothing here needs. Empty on an archive and on a machine without rules. What the history
 * at this change does not know is not told of: it can be of a history that is not merged yet, or of a change that is just being made.
 * The stored copies are not read, so some of them can be damaged. `known` saves reading the library if it is of this change.
 */
export async function findLeaving(deps: LeavingDeps, at: ChangeId, known?: LibraryAt): Promise<readonly Content[]> {
    const {store, peekState} = deps
    if (await holdsAll(deps, at)) {
        return []
    }
    const {records, conflicts, samples, part} = known?.head === at ? known : await readLibrary(deps, at)
    const {entries} = await peekState(at, records)
    const needed = new Set([
        ...[...versionsBy(part, records, samples), ...neededBy(part, {records, conflicts})].map(({hash}) => hash),
        // Such as a file that could not leave the folder: it only ever goes if its audio is stored. Or what an edit began from.
        ...[...entries.values()].map(({hash}) => hash),
    ])
    const stored = await store.list()
    const idle = allVersionsOf(samples).filter(({hash}) => !needed.has(hash) && stored.has(hash))
    const isOwn = await mapLimited(idle, FILES_AT_ONCE, ({hash}) => isOwnFile(store, hash))
    return idle.filter((_, index) => isOwn[index])
}

export const amountOf = (contents: readonly Content[]): AudioAmount =>
    ({files: contents.length, bytes: contents.reduce((sum, {size}) => sum + size, 0)})

/** The samples that have, or had, one of these contents, by where they are or were last. The contents are given for each. */
async function samplesWith({journal}: LeavingDeps, at: ChangeId, wanted: ReadonlySet<ContentHash>): Promise<ReadonlyMap<LibraryPath, readonly ContentHash[]>> {
    if (wanted.size === 0) {
        return new Map()
    }
    const records = await journal.records(at)
    const found = new Map<LibraryPath, ContentHash[]>()
    for (const [id, {lastPath, contents}] of await journal.samples(at)) {
        const those = [...contents.keys()].filter(hash => wanted.has(hash))
        if (those.length > 0) {
            const name = records.get(id)?.path ?? lastPath
            found.set(name, [...found.get(name) ?? [], ...those])
        }
    }
    return new Map([...found].sort(([a], [b]) => a < b ? -1 : 1))
}

/** What to tell of an error of the disk, or of one that this program has found itself. Any other is a mistake in the program. */
function reasonOf(error: unknown): string {
    if (error instanceof Error && !(error instanceof ManagerError) && errorCode(error) === undefined) {
        throw error
    }
    return error instanceof Error ? error.message : String(error)
}

export interface LettingGoDeps extends LeavingDeps {
    readonly journal: LeavingDeps['journal'] & Pick<Journal, 'head'>
    readonly store: LeavingDeps['store'] & Pick<BlobStore, 'drop'>
    readonly finish: PendingChanges['finish']
    /** Does work with the library's lock. */
    readonly withLibrary: <T>(work: () => Promise<T>) => Promise<T>
}

/** What came of it, for the report of the sync. `kept` is what the last look at the folder found. */
export type LetGo = Pick<SyncReport, 'released' | 'stillLeaving' | 'notConfirmed' | 'notRemoved' | 'kept'>

const NOTHING: LetGo = {released: amountOf([]), stillLeaving: amountOf([]), notConfirmed: [], notRemoved: [], kept: []}

/** Removes these from the store, as many as can be, and gives the reason for each that could not be. */
async function dropAll(store: LettingGoDeps['store'], contents: readonly Content[]): Promise<ReadonlyMap<ContentHash, string>> {
    const failed = new Map<ContentHash, string>()
    // Folder by folder, as a store can then flush each for many files at once.
    const folders = new Map<string, ContentHash[]>()
    for (const {hash} of contents) {
        const folder = path.dirname(store.pathOf(hash))
        const inFolder = folders.get(folder) ?? []
        inFolder.push(hash)
        folders.set(folder, inFolder)
    }
    await mapLimited([...folders.values()], FILES_AT_ONCE, hashes => mapLimited(hashes, IN_FOLDER_AT_ONCE, async hash => {
        try {
            await store.drop(hash)
        } catch (e) {
            failed.set(hash, reasonOf(e))
        }
    }))
    return failed
}

/** What archives have confirmed when they were asked now. */
interface Asked {
    /** Only what `confirm` returned gets in here: what an archive said before, in this sync or an earlier one, is no proof. */
    readonly confirmed: ReadonlySet<ContentHash>
    /** For what is told in the end, and for nothing else. */
    readonly hadArchive: boolean
    /** What was wrong on this machine, so that it could not ask one of them; null if nothing was. */
    readonly trouble: string | null
    /** Whether nothing may go, whatever was confirmed: one of them has our store folder, or that could not be found out here. */
    readonly isBarred: boolean
}

type Asking = Pick<Session, 'confirm' | 'isOpen' | 'isArchive' | 'sharesStore'>

/**
 * Asks each of them, also once everything is confirmed: any of them can turn out to have our store folder. An archive that cannot be
 * reached, or fails, does not stop the others.
 */
async function askAll(sessions: readonly Asking[], contents: readonly Content[]): Promise<Asked> {
    const confirmed = new Set<ContentHash>()
    let hadArchive = false
    for (const session of sessions) {
        hadArchive = hadArchive || (session.isOpen() && session.isArchive())
        try {
            const sound = await session.confirm(contents.filter(({hash}) => !confirmed.has(hash)))
            sound.forEach(hash => confirmed.add(hash))
        } catch (e) {
            // Of this machine: a session keeps what is wrong with the other one to itself.
            return {confirmed, hadArchive, trouble: reasonOf(e), isBarred: true}
        }
        if (session.sharesStore()) {
            // Nothing goes now, so the others need not read for hours.
            return {confirmed, hadArchive, trouble: null, isBarred: true}
        }
    }
    return {confirmed, hadArchive, trouble: null, isBarred: false}
}

/**
 * The last step of a sync, by whoever holds `sync.lock`. Has the archives among these machines read what may go, and lets go of what at
 * least one of them confirms, unless one of them turns out to have the store folder of this machine. That can take hours, in which the owner can work here, so what may go is found anew afterwards, and
 * nothing goes that was not to go before as well. Only that second look and the removal need the library's lock.
 * `known` is what the sync has read of the library. It only serves to say what to ask for.
 */
export async function letGo(deps: LettingGoDeps, sessions: readonly Asking[], known?: LibraryAt): Promise<LetGo> {
    const {journal, store, finish, withLibrary} = deps
    // Without the lock, as `status` does it: this only says what to ask for.
    const asked = await findLeaving(deps, await journal.head(), known)
    if (asked.length === 0) {
        return NOTHING
    }
    const wasAsked = new Set(asked.map(({hash}) => hash))
    const {confirmed, hadArchive, trouble, isBarred} = await askAll(sessions, asked)

    const removeConfirmed = async () => {
        // The folder first: a file that has yet to leave it needs its audio for that.
        const kept = (await finish())?.kept ?? []
        const head = await journal.head()
        const now = await findLeaving(deps, head)
        const going = now.filter(({hash}) => wasAsked.has(hash) && confirmed.has(hash))
        return {head, now, going, kept, failed: await dropAll(store, going)}
    }
    const lookOnly = async () => {
        const head = await journal.head()
        return {head, now: await findLeaving(deps, head), going: [], kept: [], failed: new Map<ContentHash, string>()}
    }
    const {head, now, going, kept, failed} = confirmed.size > 0 && !isBarred ? await withLibrary(removeConfirmed) : await lookOnly()

    const isGone = new Set(going.filter(({hash}) => !failed.has(hash)).map(({hash}) => hash))
    const staying: Content[] = []
    for (const content of now) {
        // Of what failed, some can be gone all the same, if only making that durable failed.
        if (!isGone.has(content.hash) && (!failed.has(content.hash) || await isOwnFile(store, content.hash))) {
            staying.push(content)
        }
    }
    const waited = staying.filter(({hash}) => wasAsked.has(hash)).map(({hash}) => hash)
    const unconfirmed = waited.filter(hash => !confirmed.has(hash))
    const reasons = new Map([...failed, ...trouble === null ? [] : waited.map((hash): [ContentHash, string] => [hash, trouble])])
    return {
        released: amountOf(going.filter(({hash}) => isGone.has(hash))), stillLeaving: amountOf(staying), kept,
        notConfirmed: hadArchive && trouble === null ? [...(await samplesWith(deps, head, new Set(unconfirmed))).keys()] : [],
        notRemoved: [...await samplesWith(deps, head, new Set(reasons.keys()))].flatMap(([name, hashes]) =>
            [...new Set(hashes.map(hash => reasons.get(hash) ?? ''))].map(reason => ({path: name, reason}))),
    }
}
