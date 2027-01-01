import {lstat} from "node:fs/promises"
import {BlobStore} from "@/manager/blob-store"
import {describeConflicts} from "@/manager/conflicts"
import {canHold} from "@/manager/disk-names"
import {ManagerError} from "@/manager/errors"
import {errorCode, mapLimited} from "@/manager/files"
import {FolderScan, listFolder, scanListing} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {Part, partOf, recordsHere, unsettledRules} from "@/manager/holding/part"
import {withSameAudio} from "@/manager/holding/same-audio"
import {Journal} from "@/manager/journal/git-journal"
import {Layout, statsIfAny} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import {occupancyOf} from "@/manager/planner"
import {progressOf} from "@/manager/projection-manifest"
import {followedIn} from "@/manager/skipped-files"
import {readSharing} from "@/manager/sync/sharing"
import {Sharing, SyncReport} from "@/manager/sync/types"
import {ChangeId, Conflict, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

/** A file that the library does not know, where it has samples of its own, or needs a folder for them or is one. */
export interface FileInTheWay {
    readonly path: LibraryPath
    /** Sorted, and never empty. `record` leaves the file alone as long as they are there. */
    readonly samples: readonly LibraryPath[]
    /** That none of them belongs on this machine, so that none is put there once the file is gone. */
    readonly notHeld?: true
    /**
     * For one that is not held: that the file has just the audio of the sample. It is 'stored' if the stored copy was read just now and is
     * right, and 'not sound' if that is missing or damaged, so that the file may be the only good one.
     */
    readonly sameAudio?: 'stored' | 'not sound'
}

export interface LibraryStatus {
    readonly head: ChangeId
    /** How many live samples there are, and their total size. */
    readonly samples: number
    readonly bytes: number
    /** Those of them that do not belong on this machine. They are told of nowhere else: nothing is wrong with them. */
    readonly notHeld: {readonly samples: number; readonly bytes: number}
    /** As in the report of a sync. */
    readonly unsettledRules: SyncReport['unsettledRules']
    /**
     * Whether the folder has yet to follow the journal. Until it has, the samples that are changing are `waiting`, and
     * `scan` compares with what the tool has put there so far. A file that is on its way is not in the folder, nor in `scan`.
     */
    readonly pending: boolean
    /**
     * Whether another command was changing the folder while it was looked at, each time that was tried. Then `scan` and
     * `waiting` can name files that are only on their way. Otherwise they are true, also if `pending` is.
     */
    readonly updating: boolean
    /**
     * Live samples that belong here whose current content the tool has not put at their path: another file or an edit of an
     * older version is in the way, its file cannot be read, the content is missing, or the system does not allow it. Also files of
     * samples that are deleted or do not belong here, and that could not be removed. A file the owner removed is in `scan` instead.
     */
    readonly waiting: readonly LibraryPath[]
    /** Those of `waiting` whose path is too long for this disk, with the folder that they are in. Another may take it. */
    readonly tooLong: readonly LibraryPath[]
    /** Those of the unknown files in `scan` that are where a sample belongs. */
    readonly inTheWay: readonly FileInTheWay[]
    /** Files of samples that are deleted or do not belong here, and that stay because the store has lost their content: they may be the only copies. */
    readonly lastCopies: readonly LibraryPath[]
    /** What machines changed without knowing of one another, by path, as the journal has it. */
    readonly conflicts: readonly Conflict[]
    readonly scan: FolderScan
    /** What was true at the last sync with each machine. Nobody is asked for it now. */
    readonly sharing: Sharing
}

const ATTEMPTS = 4
const NAMES_AT_ONCE = 8

const bytesOf = (samples: readonly SampleRecord[]): number => samples.reduce((sum, {content}) => sum + content.size, 0)

/** What a comparison of the library with the state of its folder shows. */
export type Unfollowed = Pick<LibraryStatus, 'waiting' | 'tooLong' | 'lastCopies'>

/**
 * What `waiting`, `tooLong` and `lastCopies` say, for `status` and `check`. `records` are those that belong here. `changed` are the files that are gone, or not
 * as the tool wrote them as far as can be told.
 */
export async function findWaiting(folder: string, records: ReadonlyMap<SampleId, SampleRecord>, {entries}: FolderState,
    changed: ReadonlySet<LibraryPath>, isStored: (content: Content) => Promise<boolean>): Promise<Unfollowed> {
    const waiting = new Set<LibraryPath>()
    for (const {id, path, content} of records.values()) {
        const entry = entries.get(path)
        if (entry?.id !== id || entry.hash !== content.hash) {
            waiting.add(path)
        }
    }
    const lastCopies: LibraryPath[] = []
    for (const [name, {id, hash, size}] of entries) {
        if (records.has(id) || changed.has(name)) {
            continue
        }
        if (await isStored({hash, size})) {
            waiting.add(name)
        } else {
            lastCopies.push(name)
        }
    }
    const sorted = [...waiting].sort()
    const isHeld = await mapLimited(sorted, NAMES_AT_ONCE, name => canHold(folder, name))
    return {waiting: sorted, tooLong: sorted.filter((_, index) => !isHeld[index]), lastCopies: lastCopies.sort()}
}

function findInTheWay(live: readonly SampleRecord[], part: Part, unknown: readonly LibraryPath[]): readonly FileInTheWay[] {
    if (unknown.length === 0) {
        return []
    }
    // By the rule that `record` has for them.
    const occupancy = occupancyOf(live)
    const pathOf = new Map(live.map(({id, path}) => [id, path]))
    return unknown.flatMap(file => {
        const samples = [...new Set(occupancy.others(file))].flatMap(id => pathOf.get(id) ?? []).sort()
        return samples.length === 0 ? [] : [{path: file, samples, ...samples.some(part.holds) ? {} : {notHeld: true as const}}]
    })
}

/** Changes whenever the state file is replaced. */
async function markOf(file: string): Promise<string> {
    const found = await statsIfAny(lstat, file)
    return found ? [found.ino, found.size, found.mtimeMs, found.ctimeMs].join(':') : 'none'
}

export interface StatusDeps {
    readonly layout: Layout
    /** The ID of this machine. */
    readonly machine: string
    readonly journal: Journal
    readonly store: BlobStore
}

/**
 * Compares journal, state and folder without taking the lock. If a change is applied meanwhile, or files are moved in the
 * folder, the parts would be of different moments, so it looks again. If files are still being moved the last time, that
 * is `updating`; if change follows change, the library is LOCKED.
 */
export async function readStatus({layout, machine, journal, store}: StatusDeps,
    readState: (head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>) => Promise<FolderState>):
    Promise<LibraryStatus> {
    const {folder, state: file, aside} = layout
    const {archive: isArchive} = await loadMachine(layout.machine)
    let last: LibraryStatus | null = null
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const mark = await markOf(file)
        const progress = await progressOf(aside)
        const head = await journal.head()
        const hasChanged = async (): Promise<boolean> => await journal.head() !== head || await markOf(file) !== mark
        try {
            const records = await journal.records(head)
            const entries = await journal.conflicts(head)
            const conflicts = describeConflicts({records, conflicts: entries})
            const part = await partOf(journal, machine, head, records)
            const here = recordsHere(part, records)
            const state = await readState(head, records)
            const listing = await listFolder(folder, followedIn(state.entries, here))
            const found = await scanListing(folder, listing, state)
            // The file of a sample that is deleted or does not belong here is not missed.
            const missing = found.missing.filter(name => {
                const entry = state.entries.get(name)
                return entry !== undefined && here.has(entry.id)
            })
            const scan = {...found, missing}
            const changed = new Set([...found.missing, ...[...found.edited, ...found.unjudged].map(file => file.path)])
            const waiting = await findWaiting(folder, here, state, changed, store.holds)
            const sharing = await readSharing({layout, machine, journal, store, peekState: readState}, {head, records, conflicts: entries, part, here, waiting: waiting.waiting})
            const live = [...records.values()].filter(record => !record.deleted)
            const inTheWay = await withSameAudio(folder, findInTheWay(live, part, scan.unknown), listing.files, live, store)
            const updating = await progressOf(aside) !== progress
            const isStale = await hasChanged()
            if (updating || !isStale) {
                const away = live.filter(({path}) => !part.holds(path))
                const status = {
                    head, samples: live.length, bytes: bytesOf(live), notHeld: {samples: away.length, bytes: bytesOf(away)},
                    unsettledRules: unsettledRules(part, isArchive),
                    pending: state.applied !== head, updating, conflicts, scan, inTheWay, ...waiting,
                    sharing,
                }
                if (!updating) {
                    return status
                }
                last = status
            }
        } catch (e) {
            // A file that was listed can be moved away before it is read.
            if (errorCode(e) !== 'ENOENT' && !await hasChanged() && await progressOf(aside) === progress) {
                throw e
            }
        }
    }
    if (last !== null && last.head === await journal.head()) {
        return last
    }
    throw new ManagerError('LOCKED', `The library is being changed, so its status cannot be told: try again. `
        + `Folder: ${folder}`, [folder])
}
