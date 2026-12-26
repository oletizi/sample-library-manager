import {BlobStore} from "@/manager/blob-store"
import {DiskFile, hashDiskFiles, listFolder, locate, OnUnreadable, tolerantHash} from "@/manager/folder-scanner"
import {FolderEntry, FolderState, markEdited} from "@/manager/folder-state"
import {createFolderWriter, FolderWriter} from "@/manager/folder-writer"
import {Journal} from "@/manager/journal/git-journal"
import {alteredFields} from "@/manager/merge/writes"
import {pathKey} from "@/manager/paths"
import {addedFile, addsIn, Aside, discardAside, openAside} from "@/manager/projection-manifest"
import {describeFolder, recover} from "@/manager/projection-recovery"
import {ChangeId, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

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

/** Judges a file that does not hold what the journal has for its path. */
function judge(record: SampleRecord, file: DiskFile, hash: string, versions: readonly Content[]): FolderEntry {
    const {id, content} = record
    const {size, mtimeMs} = file
    if (versions.some(version => version.hash === hash)) {
        return {id, hash, size, mtimeMs}
    }
    // Nobody knows which version was edited. Any but the current one makes `record` keep both.
    const base = versions.find(version => version.hash !== content.hash) ?? content
    return markEdited({id, hash: base.hash, size: base.size, mtimeMs})
}

/** What is certain, or likely, about the folder without its state. */
export interface Hints {
    /** Entries of files, from a projection's notes. */
    readonly known?: Entries
    /** The last change, if the folder may not have followed it yet. */
    readonly pending?: ChangeId
    /** With `pending`, the change that the folder had followed before that, if it is known. */
    readonly from?: ChangeId
    /** Given by a caller that goes on past what cannot be read. */
    readonly onUnreadable?: OnUnreadable
}

/** A located file and what its content is. */
interface Found {
    readonly name: LibraryPath
    readonly file: DiskFile
    readonly hash: string
}

/** The live samples that are not as they were at `from`, as they were then. */
function outdated(then: Records, records: Records): SampleRecord[] {
    return [...then.values()].filter(record => {
        const now = records.get(record.id)
        return !record.deleted && (now === undefined || alteredFields(record, now).length > 0)
    })
}

function entryFor({file: {size, mtimeMs}, hash}: Found, base: FolderEntry): FolderEntry {
    return base.hash === hash ? {...base, size, mtimeMs} : markEdited(base)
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
 * Works out what the tool must have written to the folder, from the files' contents. Writes nothing. The
 * state it returns applies no change, so the folder counts as pending until it has been projected again.
 */
export async function rebuildState(folder: string, journal: Journal, records: Records,
    {known = new Map(), pending, from, onUnreadable}: Hints = {}): Promise<FolderState> {
    const {files} = await listFolder(folder, onUnreadable)
    const hash = onUnreadable && tolerantHash(folder, onUnreadable)
    const live = new Map([...records.values()].filter(record => !record.deleted).map(record => [record.path, record]))
    const located = new Map<LibraryPath, Found>()

    /** Reads the files of these paths, unless they have been read already. */
    async function look(paths: Iterable<LibraryPath>): Promise<void> {
        const taken = new Set([...located.values()].map(({file}) => file))
        const more = [...locate(files.filter(file => !taken.has(file)), [...paths].filter(name => !located.has(name)))]
        const hashes = await hashDiskFiles(folder, more.map(([, file]) => file), hash)
        more.forEach(([name, file], index) => located.set(name, {name, file, hash: hashes[index]}))
    }

    await look(live.keys())
    await look(known.keys())
    const attribution = new Attribution()
    for (const found of located.values()) {
        const record = live.get(found.name)
        const entry = known.get(found.name)
        const {size, mtimeMs} = found.file
        if (record?.content.hash === found.hash) {
            attribution.give(found, {id: record.id, hash: found.hash, size, mtimeMs})
        } else if (entry) {
            attribution.give(found, entryFor(found, entry))
        }
    }

    // Where the samples that the folder has yet to follow were, if there are files that nothing explains yet.
    let then: Records | null = null
    const earlier: {found: Found; base: FolderEntry}[] = []
    if (pending !== undefined && attribution.entries.size < files.length) {
        then = from === undefined ? null : await journal.records(from)
        const before = then ? outdated(then, records) : (await journal.deltas(pending)).flatMap(delta =>
            delta.before && !delta.before.deleted ? [delta.before] : [])
        await look(before.map(record => record.path))
        for (const {id, path: name, content} of before) {
            const found = located.get(name)
            if (found) {
                earlier.push({found, base: {id, hash: content.hash, size: content.size, mtimeMs: found.file.mtimeMs}})
            }
        }
    }
    for (const {found, base} of earlier.filter(({found: {hash}, base}) => hash === base.hash)) {
        if (attribution.isOpen(found, base.id)) {
            attribution.give(found, entryFor(found, base))
        }
    }

    // If a sample's file is known to be elsewhere, what is at its path is none of the tool's. Nor is it if the
    // folder is known not to have had the sample there.
    const isUnclear = (found: Found): boolean => {
        const record = live.get(found.name)
        return record !== undefined && attribution.isOpen(found, record.id) && wasAt(record.id, found.name)
    }
    function wasAt(id: SampleId, name: LibraryPath): boolean {
        const earlier = then?.get(id)
        return then === null || (earlier?.deleted === false && pathKey(earlier.path) === pathKey(name))
    }
    const unclear = [...located.values()].filter(isUnclear)
    if (unclear.length > 0) {
        const ids = unclear.flatMap(({name}) => live.get(name)?.id ?? [])
        const versions = await versionsOf(journal, new Set(ids))
        for (const found of unclear) {
            const record = live.get(found.name)
            if (record) {
                attribution.give(found, judge(record, found.file, found.hash, versions.get(record.id) ?? []))
            }
        }
    }
    for (const {found, base} of earlier) {
        if (attribution.isOpen(found, base.id)) {
            attribution.give(found, entryFor(found, base))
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
    const {entries} = await describeFolder(last, new Map())
    return {
        known: entries, discard: () => discardAside(last.dir),
        ...last.manifest.head === head ? {} : {pending: head},
    }
}
