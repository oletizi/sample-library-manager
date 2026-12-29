/** Which files of the sample folder a sync leaves out, as it only sends what is recorded. */
import {scanFolder} from "@/manager/folder-scanner"
import {Journal} from "@/manager/journal/git-journal"
import {PendingChanges} from "@/manager/pending-changes"
import {followedIn} from "@/manager/skipped-files"
import {LibraryPath} from "@/manager/types"

/**
 * New files, and those that are edited or may be. A file that was removed is none: its audio is stored. Needs the library's lock, so
 * that no file is on its way.
 */
export async function unrecordedFiles(folder: string, journal: Journal, {peekState}: Pick<PendingChanges, 'peekState'>):
    Promise<readonly LibraryPath[]> {
    // Another command can have recorded a change since the merge.
    const head = await journal.head()
    const records = await journal.records(head)
    const state = await peekState(head, records)
    const {edited, unknown} = await scanFolder(folder, state, {followed: followedIn(state.entries, records)})
    return [...edited.map(({path}) => path), ...unknown].sort()
}
