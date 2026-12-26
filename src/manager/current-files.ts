import {DiskFile, hashDiskFiles, listFolder, locate, looksUnchanged, OnUnreadable, tolerantHash} from "@/manager/folder-scanner"
import {asFound, FolderEntry, FolderState} from "@/manager/folder-state"
import {ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

/**
 * The state with every file as the current version of its sample that holds just that, though the state has it as
 * another version, or as an edit of one: the owner took an edit back, or made the same one as was recorded since.
 * Only the file that counts as the sample's own is looked at. A second one is still something to be told of.
 *
 * Returns the state itself if there is no such file. Writes nothing. Reads only files that are not as the state has
 * them, and whose size is right. One that cannot be read is not taken for the current version, and stops nothing here:
 * whoever needs its content finds that out.
 */
export async function withCurrentFiles(folder: string, state: FolderState, records: ReadonlyMap<SampleId, SampleRecord>,
    onUnreadable?: OnUnreadable): Promise<FolderState> {
    const currentOf = ({id}: FolderEntry): SampleRecord | undefined => {
        const record = records.get(id)
        return record?.deleted === false ? record : undefined
    }
    const isOther = (entry: FolderEntry): boolean => {
        const record = currentOf(entry)
        return record !== undefined && record.content.hash !== entry.hash
    }
    // Mostly there is none, and then the folder need not be listed.
    if (![...state.entries.values()].some(isOther)) {
        return state
    }
    const located = locate((await listFolder(folder, onUnreadable)).files, state.entries.keys())
    const own = new Map<SampleId, LibraryPath>()
    for (const [name, entry] of state.entries) {
        if (located.has(name) && (!own.has(entry.id) || currentOf(entry)?.path === name)) {
            own.set(entry.id, name)
        }
    }
    const likely: {name: LibraryPath; file: DiskFile; id: SampleId; hash: ContentHash}[] = []
    for (const [name, entry] of state.entries) {
        const [file, record] = [located.get(name), currentOf(entry)]
        if (file && record && isOther(entry) && own.get(entry.id) === name && !looksUnchanged(file, entry)
            && file.size === record.content.size) {
            likely.push({name, file, id: entry.id, hash: record.content.hash})
        }
    }
    const hashes = await hashDiskFiles(folder, likely.map(({file}) => file),
        tolerantHash(folder, onUnreadable ?? (() => undefined)))
    const found = likely.filter(({hash}, index) => hashes[index] === hash)
    if (found.length === 0) {
        return state
    }
    const entries = new Map(state.entries)
    found.forEach(({name, file, id, hash}) => entries.set(name, asFound({id, hash, ...file}, file)))
    return {...state, entries}
}
