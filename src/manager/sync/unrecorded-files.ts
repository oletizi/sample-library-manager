/** Which files of the sample folder a sync leaves out, as it only sends what is recorded. */
import {errorCode} from "@/manager/files"
import {scanFolder} from "@/manager/folder-scanner"
import {Journal} from "@/manager/journal/git-journal"
import {PendingChanges} from "@/manager/pending-changes"
import {followedIn} from "@/manager/skipped-files"
import {Unrecorded} from "@/manager/sync/types"
import {ContentHash} from "@/manager/types"
import {hashIfReadable} from "@/manager/unreadable"

/** A file that is gone by the time it is read counts as one that cannot be read. */
async function hashIfThere(file: string): Promise<ContentHash | null> {
    try {
        return await hashIfReadable(file)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return null
        }
        throw e
    }
}

/**
 * Needs the library's lock, so that no file is on its way. A file that was removed from the folder is not named: its audio is stored.
 * Never rejects, as this is only told, and is no reason to end a sync that can send all that is recorded.
 */
export async function unrecordedFiles(folder: string, journal: Journal, {peekState, here}: Pick<PendingChanges, 'peekState' | 'here'>): Promise<Unrecorded> {
    try {
        // Another command can have recorded a change since the merge.
        const head = await journal.head()
        const records = await journal.records(head)
        const state = await peekState(head, records)
        const {edited, unknown, unreadable, unsupported} = await scanFolder(folder, state, {
            followed: followedIn(state.entries, await here(head, records)), hash: hashIfThere,
        })
        return {
            files: [...edited.map(({path}) => path), ...unknown].sort(), unreadable: unreadable.map(({path}) => path).sort(),
            unsupported: [...unsupported].sort(), problem: null,
        }
    } catch (e) {
        return {files: [], unreadable: [], unsupported: [], problem: e instanceof Error ? e.message : String(e)}
    }
}
