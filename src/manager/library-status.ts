import {lstat} from "node:fs/promises"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {FolderScan, scanFolder} from "@/manager/folder-scanner"
import {FolderState, StateLine} from "@/manager/folder-state"
import {Journal} from "@/manager/git-journal"
import {Layout, statsIfAny} from "@/manager/layout"
import {ChangeId, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export interface LibraryStatus {
    readonly head: ChangeId
    /** How many live samples there are, and their total size. */
    readonly samples: number
    readonly bytes: number
    /**
     * Whether the folder has yet to follow the journal. Until it has, `scan` compares with the older state,
     * and the samples that are changing are `waiting`.
     */
    readonly pending: boolean
    /**
     * Live samples whose current content the tool has not put at their path: another file or an edit of an
     * older version is in the way, the content is missing, or the system does not allow it. Also files of
     * deleted samples that could not be removed. A file the owner removed is in `scan` instead.
     */
    readonly waiting: readonly LibraryPath[]
    readonly scan: FolderScan
}

const ATTEMPTS = 4

/** Entries of files that are still as the tool wrote them although their sample is deleted. */
function leftOver(records: ReadonlyMap<SampleId, SampleRecord>, {entries}: FolderState, scan: FolderScan): StateLine[] {
    const explained = new Set([...scan.missing, ...scan.edited.map(edit => edit.path)])
    return [...entries].filter(([name, {id}]) => records.get(id)?.deleted && !explained.has(name))
        .map(([name, entry]) => ({path: name, ...entry}))
}

function waitingFor(live: readonly SampleRecord[], {entries}: FolderState): LibraryPath[] {
    return live.filter(({id, path, content}) => {
        const entry = entries.get(path)
        return entry?.id !== id || entry.hash !== content.hash
    }).map(record => record.path)
}

/** Changes whenever the state file is replaced. */
async function markOf(file: string): Promise<string> {
    const found = await statsIfAny(lstat, file)
    return found ? [found.ino, found.size, found.mtimeMs, found.ctimeMs].join(':') : 'none'
}

/**
 * Compares journal, state and folder without taking the lock. If a change is applied meanwhile, the parts
 * would be of different moments, so it looks again; if that goes on, the library is LOCKED.
 */
export async function readStatus({folder, state: file}: Layout, journal: Journal,
    readState: (head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>) => Promise<FolderState>):
    Promise<LibraryStatus> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const mark = await markOf(file)
        const head = await journal.head()
        const hasChanged = async (): Promise<boolean> => await journal.head() !== head || await markOf(file) !== mark
        try {
            const records = await journal.records(head)
            const state = await readState(head, records)
            const scan = await scanFolder(folder, state)
            if (!await hasChanged()) {
                const live = [...records.values()].filter(record => !record.deleted)
                return {
                    head, samples: live.length, bytes: live.reduce((sum, {content}) => sum + content.size, 0),
                    pending: state.applied !== head, scan,
                    waiting: [...new Set([...waitingFor(live, state),
                        ...leftOver(records, state, scan).map(line => line.path)])].sort(),
                }
            }
        } catch (e) {
            // A file that was listed can be moved away before it is read.
            if (errorCode(e) !== 'ENOENT' && !await hasChanged()) {
                throw e
            }
        }
    }
    throw new ManagerError('LOCKED', `The library is being changed, so its status cannot be told: try again. `
        + `Folder: ${folder}`, [folder])
}
