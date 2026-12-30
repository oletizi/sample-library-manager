import {hashDiskFiles, listFolder, locate} from "@/manager/folder-scanner"
import {asFound, FolderState, markEdited} from "@/manager/folder-state"
import {Part} from "@/manager/holding/part"
import {RecordedFiles} from "@/manager/recorded-files"
import {liveOf} from "@/manager/sync/contents"
import {SampleId, SampleRecord} from "@/manager/types"

/**
 * The state with the new files that a change has recorded as samples which do not belong here. The tool did not write them, but
 * their audio is stored now, so they leave the folder as every other file of such a sample does, with the same care. Returns the
 * state itself if there are none, and writes nothing.
 */
export async function withRecordedLeaving(folder: string, state: FolderState, records: ReadonlyMap<SampleId, SampleRecord>, part: Part,
    recorded: RecordedFiles): Promise<FolderState> {
    const leaving = recorded.size === 0 ? [] : liveOf(records).filter(({path, content}) =>
        recorded.get(path) === content.hash && !state.entries.has(path) && !part.holds(path))
    if (leaving.length === 0) {
        return state
    }
    const paths = leaving.map(({path}) => path)
    const files = locate((await listFolder(folder, () => paths)).files, paths)
    const there = leaving.flatMap(({id, path, content}) => {
        const file = files.get(path)
        return file === undefined ? [] : [{path, file, entry: {id, hash: content.hash, size: content.size, mtimeMs: file.mtimeMs}}]
    })
    const found = await hashDiskFiles(folder, there.map(({file}) => file))
    const entries = new Map(state.entries)
    // One that was altered since it was recorded is an edit of the sample.
    there.forEach(({path, file, entry}, index) => entries.set(path, found[index] === entry.hash ? asFound(entry, file) : markEdited(entry)))
    return {...state, entries}
}
