import {BlobStore} from "@/manager/blob-store"
import {DiskFile, hashDiskFiles, listFolder, locate} from "@/manager/folder-scanner"
import {FolderEntry, FolderState, markEdited} from "@/manager/folder-state"
import {createFolderWriter} from "@/manager/folder-writer"
import {Journal} from "@/manager/git-journal"
import {discardAside, openAside} from "@/manager/projection-manifest"
import {describeFolder, recover} from "@/manager/projection-recovery"
import {Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

type Entries = ReadonlyMap<LibraryPath, FolderEntry>
type Records = ReadonlyMap<SampleId, SampleRecord>

/** The contents each of the samples has had, without repetition, newest first. */
async function versionsOf(journal: Journal, ids: ReadonlySet<SampleId>): Promise<Map<SampleId, Content[]>> {
    const versions = new Map<SampleId, Content[]>([...ids].map(id => [id, []]))
    for (const {id} of await journal.changes()) {
        for (const {after} of await journal.deltas(id)) {
            const known = versions.get(after.id)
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

/**
 * Works out what the tool must have written to the folder, from the files' contents. `known` are entries
 * that are certain, for some of the files. Writes nothing. The state it returns applies no change, so the
 * folder counts as pending until it has been projected again.
 */
export async function rebuildState(folder: string, journal: Journal, records: Records,
    known: Entries = new Map()): Promise<FolderState> {
    const {files} = await listFolder(folder)
    const live = new Map([...records.values()].filter(record => !record.deleted).map(record => [record.path, record]))
    const located = locate(files, live.keys())
    const taken = new Set(located.values())
    const others = locate(files.filter(file => !taken.has(file)), [...known.keys()].filter(name => !located.has(name)))
    const all = [...located, ...others]
    const hashes = await hashDiskFiles(folder, all.map(([, file]) => file))

    const entries = new Map<LibraryPath, FolderEntry>()
    const accounted = new Set<SampleId>()
    const differing: {name: LibraryPath; file: DiskFile; hash: string; record: SampleRecord}[] = []
    all.forEach(([name, file], index) => {
        const hash = hashes[index]
        const record = live.get(name)
        const entry = known.get(name)
        const {size, mtimeMs} = file
        if (record?.content.hash === hash) {
            entries.set(name, {id: record.id, hash, size, mtimeMs})
            accounted.add(record.id)
        } else if (entry) {
            entries.set(name, entry.hash === hash ? {...entry, size, mtimeMs} : markEdited(entry))
            accounted.add(entry.id)
        } else if (record) {
            differing.push({name, file, hash, record})
        }
    })
    // If a sample's file is known to be elsewhere, what is at its path is none of the tool's.
    const unclear = differing.filter(({record}) => !accounted.has(record.id))
    if (unclear.length > 0) {
        const versions = await versionsOf(journal, new Set(unclear.map(({record}) => record.id)))
        for (const {name, file, hash, record} of unclear) {
            entries.set(name, judge(record, file, hash, versions.get(record.id) ?? []))
        }
    }
    return {applied: null, entries}
}

/** What a projection's own notes still say about the folder after the state was lost. */
export interface Remains {
    readonly known: Entries
    /**
     * To be called when the rebuilt state is saved: until then the notes are the only ones. If that is never
     * reached, the projector goes on from the notes itself, and comes to the same result.
     */
    discard(): Promise<void>
}

/**
 * Returns the files that an interrupted projection has in aside to the folder, before the state is rebuilt
 * from it. The notes tell which version an edited file started from, which its content cannot.
 */
export async function recoverRemains(folder: string, aside: string, store: BlobStore): Promise<Remains> {
    const last = await openAside(aside)
    if (!last) {
        return {known: new Map(), discard: async () => undefined}
    }
    const writer = createFolderWriter(folder)
    await recover(last, writer, hash => store.verify(hash), () => undefined)
    await writer.removeEmpty(last.manifest.emptied, new Set())
    await writer.flush()
    const {entries} = await describeFolder(last, new Map())
    return {known: entries, discard: () => discardAside(last.dir)}
}
