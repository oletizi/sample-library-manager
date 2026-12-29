import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {DiskFile, hashDiskFiles, listFolder, locate} from "@/manager/folder-scanner"
import {asFound, FolderEntry, FolderState, markEdited, markUncertain} from "@/manager/folder-state"
import {createFolderWriter, FolderWriter} from "@/manager/folder-writer"
import {Journal} from "@/manager/journal/git-journal"
import {pathKey} from "@/manager/paths"
import {addedFile, addsIn, Aside, discardAside, openAside, peekAside} from "@/manager/projection-manifest"
import {describeFolder, foresee, recover} from "@/manager/projection-recovery"
import {followedIn} from "@/manager/skipped-files"
import {ChangeId, Content, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {hiddenBy} from "@/manager/unreadable"

type Entries = ReadonlyMap<LibraryPath, FolderEntry>
type Records = ReadonlyMap<SampleId, SampleRecord>

/** The contents each of the samples has had, without repetition, newest first. */
async function versionsOf(journal: Journal, ids: ReadonlySet<SampleId>): Promise<Map<SampleId, Content[]>> {
    const versions = new Map<SampleId, Content[]>([...ids].map(id => [id, []]))
    for (const {id} of await journal.changes()) {
        for (const {after} of await journal.deltas(id)) {
            const known = after && versions.get(after.id)
            if (known && !known.some(({hash}) => hash === after.content.hash)) {
                known.push(after.content)
            }
        }
    }
    return versions
}

/** A file that does not hold what the journal has for its sample now. */
interface Unclear {
    readonly found: Found
    readonly id: SampleId
    /** What the sample has now; null if it is not live any more. */
    readonly current: Content | null
    /** What the sample had when the folder last followed a change, if that is known. */
    readonly earlier?: Content
}

function judge({found: {hash, file}, id, current, earlier}: Unclear, versions: readonly Content[]): FolderEntry {
    const {size, mtimeMs} = file
    if (hash !== null && versions.some(version => version.hash === hash)) {
        return {id, hash, size, mtimeMs}
    }
    // Nobody knows which version was edited. Any but the current one makes `record` keep both.
    const base = [...earlier ? [earlier] : [], ...versions].find(other => other.hash !== current?.hash) ?? current
    if (base === null) {
        throw new ManagerError('BAD_RECORD', `The history has no version of the sample ${id}`, [id])
    }
    return markUncertain({id, hash: base.hash, size: base.size, mtimeMs})
}

/** What is certain, or likely, about the folder without its state. */
export interface Hints {
    /** Entries of files, from a projection's notes. */
    readonly known?: Entries
    /** The last change, if the folder may not have followed it yet. */
    readonly pending?: ChangeId
    /** The change that the folder had followed before that, or before its last step, if it is known. */
    readonly from?: ChangeId
}

/** A located file and what its content is. */
interface Found {
    readonly name: LibraryPath
    readonly file: DiskFile
    /** Null if it cannot be read, or if it is not even known whether there is such a file. */
    readonly hash: ContentHash | null
}

/** `mark` is for a file that does not have the content of the base. */
function entryFor({file, hash}: Found, base: FolderEntry, mark: (base: FolderEntry) => FolderEntry): FolderEntry {
    return base.hash === hash ? asFound(base, file) : mark(base)
}

/** Gives files to samples, the surest first. A file goes to one sample at most. */
class Attribution {
    readonly entries = new Map<LibraryPath, FolderEntry>()
    private readonly accounted = new Set<SampleId>()

    /** Whether neither the file nor the sample is taken care of yet. */
    isOpen(found: Found, id: SampleId): boolean {
        return !this.entries.has(found.name) && !this.accounted.has(id)
    }

    give(found: Found, entry: FolderEntry): void {
        this.entries.set(found.name, entry)
        this.accounted.add(entry.id)
    }
}

/**
 * Works out what the tool must have written to the folder, from the files' contents. A file with a content that its
 * sample never had is matched by its place only, and its entry says that this is uncertain. So is one that cannot be read,
 * or may be in a folder that cannot. Writes nothing. The state it returns applies no change, so the folder counts as
 * pending until it has been projected again.
 */
export async function rebuildState(folder: string, journal: Journal, records: Records,
    {known = new Map(), pending, from}: Hints = {}): Promise<FolderState> {
    const then = from === undefined ? null : await journal.records(from)
    const before = [...then?.values() ?? []].filter(record => !record.deleted)
    let read: Promise<readonly SampleRecord[]> | null = null
    /** Without knowing where the folder was, the last change is all that it can lack. Read once, and only if it is needed. */
    const altered = (): Promise<readonly SampleRecord[]> => read ??= pending === undefined || then !== null ? Promise.resolve([])
        : journal.deltas(pending).then(deltas => deltas.flatMap(delta => delta.before && !delta.before.deleted ? [delta.before] : []))
    const {files, unreadable} = await listFolder(folder,
        async () => followedIn(known, [...records.values(), ...before, ...await altered()])())
    const isHidden = hiddenBy(unreadable)
    const live = new Map([...records.values()].filter(record => !record.deleted).map(record => [record.path, record]))
    const located = new Map<LibraryPath, Found>()
    const attribution = new Attribution()

    /** Reads the files of these paths, unless they have been read already. */
    async function look(paths: readonly LibraryPath[]): Promise<void> {
        const taken = new Set([...located.values()].map(({file}) => file))
        const more = [...locate(files.filter(file => !taken.has(file)), paths.filter(name => !located.has(name)))]
        const hashes = await hashDiskFiles(folder, more.map(([, file]) => file))
        more.forEach(([name, file], index) => located.set(name, {name, file, hash: hashes[index]}))
        for (const name of paths) {
            if (!located.has(name) && isHidden(name)) {
                located.set(name, {name, file: {name, path: name, size: 0, mtimeMs: 0}, hash: null})
            }
        }
    }

    async function judgeAll(unclear: readonly Unclear[]): Promise<void> {
        if (unclear.length > 0) {
            const versions = await versionsOf(journal, new Set(unclear.map(({id}) => id)))
            for (const each of unclear) {
                const had = versions.get(each.id) ?? []
                // The tool has removed the file of a deleted sample, so that one like it is from the owner.
                const isPutBack = pending === undefined && each.current === null
                    && had.some(version => version.hash === each.found.hash)
                if (!isPutBack) {
                    attribution.give(each.found, judge(each, had))
                }
            }
        }
    }

    const openAt = (samples: Iterable<SampleRecord>): {found: Found; record: SampleRecord}[] =>
        [...samples].flatMap(record => {
            const found = located.get(record.path)
            return found && attribution.isOpen(found, record.id) ? [{found, record}] : []
        })
    const exactly = ({id, content: {hash}}: SampleRecord, {file: {size, mtimeMs}}: Found): FolderEntry =>
        ({id, hash, size, mtimeMs})

    /** Gives files to the samples that were at their paths when the folder last followed a change. */
    async function giveAsThen(samples: readonly SampleRecord[]): Promise<void> {
        await look(samples.map(record => record.path))
        const unclear: Unclear[] = []
        for (const {found, record} of openAt(samples)) {
            const now = records.get(record.id)
            const current = now && !now.deleted ? now.content : null
            if (found.hash === record.content.hash && (current !== null || pending !== undefined)) {
                attribution.give(found, exactly(record, found))
            } else {
                unclear.push({found, id: record.id, current, earlier: record.content})
            }
        }
        await judgeAll(unclear)
    }

    // The notes come first, then what was there before: identical audio at several paths tells nothing by itself.
    await look([...known.keys()])
    for (const [name, entry] of known) {
        const found = located.get(name)
        if (found) {
            // What is there now is an edit of what the notes say, and as certain as they are.
            attribution.give(found, entryFor(found, entry, markEdited))
        }
    }
    if (pending !== undefined) {
        await giveAsThen(before)
    }
    await look([...live.keys()])
    for (const {found, record} of openAt(live.values())) {
        if (found.hash === record.content.hash) {
            attribution.give(found, exactly(record, found))
        }
    }
    if (pending === undefined) {
        // The notes tell of every file that the folder's last step changed. Any other is where it was, such as one
        // that something keeps from moving, or an edit of a sample that was deleted.
        await giveAsThen(before)
    }

    // If a file is not explained yet.
    const earlier: {found: Found; base: FolderEntry}[] = []
    if (unreadable.length > 0 || attribution.entries.size < files.length) {
        const samples = await altered()
        await look(samples.map(record => record.path))
        for (const {id, path: name, content} of samples) {
            const found = located.get(name)
            if (found) {
                earlier.push({found, base: {id, hash: content.hash, size: content.size, mtimeMs: found.file.mtimeMs}})
            }
        }
    }
    for (const {found, base} of earlier.filter(({found: {hash}, base}) => hash === base.hash)) {
        if (attribution.isOpen(found, base.id)) {
            attribution.give(found, asFound(base, found.file))
        }
    }

    // If a sample's file is known to be elsewhere, what is at its path is none of the tool's. Nor is it if the
    // folder is known not to have had the sample there.
    const wasAt = ({id, path: name}: SampleRecord): boolean => {
        const old = then?.get(id)
        return then === null || (old?.deleted === false && pathKey(old.path) === pathKey(name))
    }
    await judgeAll(openAt(live.values()).filter(({record}) => wasAt(record))
        .map(({found, record: {id, content}}) => ({found, id, current: content})))
    for (const {found, base} of earlier) {
        if (attribution.isOpen(found, base.id)) {
            attribution.give(found, entryFor(found, base, markUncertain))
        }
    }
    return {applied: null, entries: attribution.entries}
}

/** What is left of the last projection after the state was lost. */
export interface Remains extends Hints {
    /**
     * To be called when the rebuilt state is saved: until then the notes are the only ones. If that is never
     * reached, the projector goes on from the notes itself, and comes to the same result.
     */
    discard(): Promise<void>
}

/** Returns the files that a projection has in aside to the folder. */
async function bringBack(folder: string, store: BlobStore, last: Aside): Promise<FolderWriter> {
    const writer = createFolderWriter(folder)
    await recover(last, writer, hash => store.verify(hash), () => undefined)
    await writer.removeEmpty(last.manifest.emptied, new Set())
    await writer.flush()
    return writer
}

/**
 * Clears away the notes of a change that is not in the history. They must not be used: they have content as
 * the tool's own that nothing records any more. Such content that was still to be placed is put into the
 * folder, where it is an unknown file, since only the owner can say what to do with it.
 */
export async function abandonLostNotes(folder: string, aside: string, store: BlobStore,
    records: () => Promise<Records>, history: ReadonlySet<ChangeId>): Promise<void> {
    const last = await openAside(aside)
    if (!last || history.has(last.manifest.head)) {
        return
    }
    const writer = await bringBack(folder, store, last)
    const recorded = new Set([...(await records()).values()].filter(record => !record.deleted)
        .map(({content: {hash}}) => hash))
    for (const index of await addsIn(last.dir)) {
        const {name, line} = last.manifest.adds[index]
        const file = addedFile(last.dir, index)
        if (!recorded.has(line.hash) && !await writer.place(file, name)) {
            await writer.place(file, await writer.freeNameBeside(name))
        }
    }
    await writer.flush()
    await discardAside(last.dir)
}

/**
 * Returns the files that an interrupted projection has in aside to the folder, before the state is rebuilt
 * from it. The notes tell which version an edited file started from, which its content cannot.
 */
export async function recoverRemains(
    folder: string, aside: string, store: BlobStore, head: ChangeId): Promise<Remains> {
    const last = await openAside(aside)
    if (!last) {
        return {pending: head, discard: async () => undefined}
    }
    await bringBack(folder, store, last)
    return {...await hintsOf(last, head), discard: () => discardAside(last.dir)}
}

async function hintsOf(last: Aside, head: ChangeId): Promise<Hints> {
    const {entries} = await describeFolder(last, new Map())
    return {known: entries, ...last.manifest.head === head ? {} : {pending: head}}
}

/** The same hints for reading only. Files that are still in aside stay there, and so are not in the folder. */
export async function peekRemains(aside: string, head: ChangeId, history: ReadonlySet<ChangeId>): Promise<Hints> {
    const last = await peekAside(aside)
    return last && history.has(last.manifest.head) ? hintsOf(await foresee(last), head) : {pending: head}
}
