import {randomUUID} from "node:crypto"
import {link, lstat} from "node:fs/promises"
import path from "node:path"
import {historyIn} from "@/manager/ancestry"
import {BlobStore} from "@/manager/blob-store"
import {withCurrentFiles} from "@/manager/current-files"
import {damagedOf} from "@/manager/damaged-audio"
import {ManagerError} from "@/manager/errors"
import {sweepStaging} from "@/manager/file-cloner"
import {errorCode, mapLimited} from "@/manager/files"
import {FolderState, isEdited, loadState, saveState} from "@/manager/folder-state"
import {comingOrGoing, Part, partOf, recordsHere} from "@/manager/holding/part"
import {withRecordedLeaving} from "@/manager/holding/recorded-leaving"
import {Journal} from "@/manager/journal/git-journal"
import {Layout, statsIfAny} from "@/manager/layout"
import {alteredFields} from "@/manager/merge/writes"
import {CommandRunner} from "@/manager/process"
import {discardAside, isSaved, openAside, peekAside} from "@/manager/projection-manifest"
import {peekFolder} from "@/manager/projection-recovery"
import {Projection, Projector} from "@/manager/projector"
import {dropNote, NOTHING_RECORDED, readNote, RecordedFiles} from "@/manager/recorded-files"
import {abandonLostNotes, peekRemains, rebuildState, recoverRemains} from "@/manager/state-rebuild"
import {Change, ChangeId, Comparison, ContentHash, LibraryPath, SampleId, SampleRecord, Skip, SkippedMetadata} from "@/manager/types"

type Records = ReadonlyMap<SampleId, SampleRecord>

const FILES_AT_ONCE = 8

/** How the folder stands after it has followed the journal. */
export interface Followed {
    /** The head of the journal afterwards. */
    readonly change: ChangeId
    /** How many samples the change concerns. */
    readonly affected: number
    readonly skipped: readonly Skip[]
    /** Paths in the folder that do not hold what the journal has, to protect files of the owner. */
    readonly kept: readonly LibraryPath[]
    /**
     * Paths of samples whose audio the store does not have. They are left as they are, and `finishPending`, or the first
     * change that is made once the audio is there, puts it in place.
     */
    readonly missing: readonly LibraryPath[]
}

/** What was skipped is as in the plan. */
export interface ApplyResult extends Followed, SkippedMetadata {
    /**
     * Samples that belong here and whose audio this machine lacks, but an archive has, by what it said at the last sync with it: it comes with
     * the next `sync`. Until then they are left as they are. None of them is in `missing`. Sorted.
     */
    readonly toFetch: readonly LibraryPath[]
    /** For an import, how the older copy stands after it, read anew. Null if it could not be read any more, and for other changes. */
    readonly comparison: Comparison | null
    /** For an import, why there is no comparison although the import itself is done; else null. */
    readonly notCompared: string | null
}

/** What is kept and missing where nothing had to be finished before. */
export const NOTHING_LEFT: Pick<Followed, 'kept' | 'missing'> = {kept: [], missing: []}

export function union(some: readonly LibraryPath[], others: readonly LibraryPath[]): readonly LibraryPath[] {
    return [...new Set([...some, ...others])]
}

export type ApplyStep = 'stored' | 'noted' | 'committed' | 'projected' | 'state-saved'

/** The library once nothing is pending. */
export interface Settled {
    readonly head: ChangeId
    readonly state: FolderState
    /** What had to be finished, if anything. */
    readonly finished: Followed | null
}

/** Keeps the sample folder up to date with the journal. All but `peekState` need the library's lock. */
export interface PendingChanges {
    /** Brings the folder up to date with what was recorded before, if it is not. */
    settle(): Promise<Settled>
    /**
     * Settles, and then puts audio in place that has come into the store since the folder followed the head. Records
     * nothing. Files that still have to be left as they are, are `kept` each time. Null if there are none and nothing was done.
     */
    finish(): Promise<Followed | null>
    /**
     * What keeps the folder from being as the head has it, though the store seems to hold it: by path, the audio whose stored copy
     * is damaged. It is what a sample is to have, or what is in a file that is to go and may be the last copy.
     */
    findDamaged(): Promise<ReadonlyMap<LibraryPath, readonly ContentHash[]>>
    /** The live samples that belong on this machine at a change with these records, which alone are to have a file. */
    here(head: ChangeId, records: Records): Promise<Records>
    /** Notes which files hold what their samples have now, given the state that `settle` returned and its records. */
    noteCurrent(state: FolderState, records: Records): Promise<FolderState>
    /**
     * Brings the folder up to date with the head, which has just moved there from what the state applies. `sound` is as for
     * the projector.
     */
    followHead(head: ChangeId, records: Records, state: FolderState, recorded: RecordedFiles,
        sound?: ReadonlySet<ContentHash>): Promise<Projection>
    /** What the tool last wrote to the folder, for reading only: a lost note is rebuilt but not saved. */
    peekState(head: ChangeId, records: Records): Promise<FolderState>
}

export interface PendingDeps {
    readonly layout: Layout
    /** The ID of this machine. */
    readonly machine: string
    readonly journal: Journal
    readonly store: BlobStore
    readonly project: Projector['project']
    readonly runner: CommandRunner
    readonly onStep: (step: ApplyStep) => void
}

/** Does work that records a change, and tells a failure after that from one before it. */
export async function recording<T>(work: (onRecorded: (change: ChangeId) => void) => Promise<T>): Promise<T> {
    const recorded: ChangeId[] = []
    try {
        return await work(change => recorded.push(change))
    } catch (e) {
        const [change] = recorded
        if (change === undefined) {
            throw e
        }
        const cause = e instanceof Error ? e.message : String(e)
        throw new ManagerError('RECORDED_NOT_APPLIED', `Change ${change.slice(0, 10)} is recorded, but the sample `
            + `folder may not be up to date with it yet, because of this: ${cause}. The next add, mv, rm, record, import, undo, redo, `
            + 'resolve, hold, release or sync finishes that. If the cause is still there, those fail too, so remove it first',
            [cause, ...e instanceof ManagerError ? e.details : []], change)
    }
}

/** The samples that are shown differently, among them those that only one of the two has. */
export function alteredBetween(before: Records, after: Records): ReadonlySet<SampleId> {
    const altered = new Set([...before.keys()].filter(id => !after.has(id)))
    for (const [id, record] of after) {
        const earlier = before.get(id)
        if (earlier === undefined || alteredFields(earlier, record).length > 0) {
            altered.add(id)
        }
    }
    return altered
}

/** The library at one change, and what of it belongs on this machine. */
export interface PartOfLibrary {
    readonly records: Records
    readonly part: Part
}

/** Those of them that belong here before or after, and the samples that begin or cease to. */
export function alteredHere(before: PartOfLibrary, after: PartOfLibrary): ReadonlySet<SampleId> {
    const isIn = ({records, part}: PartOfLibrary, id: SampleId): boolean => {
        const record = records.get(id)
        return record !== undefined && part.holds(record.path)
    }
    return new Set([...[...alteredBetween(before.records, after.records)].filter(id => isIn(before, id) || isIn(after, id)),
        ...comingOrGoing(recordsHere(before.part, before.records), recordsHere(after.part, after.records))])
}

export function countAltered(before: Records, after: Records): number {
    return alteredBetween(before, after).size
}

/** The content that the folder has for a sample at its path, if any, going by the entries. For an edit, what it began from. */
function shownAt({id, path}: SampleRecord, {entries}: FolderState): ContentHash | null {
    const entry = entries.get(path)
    return entry?.id === id ? entry.hash : null
}

/** Whether a file of the owner is at a path of the sample folder, or something else that may be in the way there. */
export async function isTaken(folder: string, name: LibraryPath): Promise<boolean> {
    try {
        return await statsIfAny(lstat, path.join(folder, name)) !== null
    } catch (e) {
        if (errorCode(e) === undefined) {
            throw e
        }
        // It cannot be looked at, or its name is too long. Projecting judges that.
        return true
    }
}

/** Null if there is no usable state file, which `isDamaged` tells apart. */
async function readState(file: string): Promise<{state: FolderState | null; isDamaged: boolean}> {
    try {
        return {state: await loadState(file), isDamaged: false}
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'BAD_RECORD') {
            return {state: null, isDamaged: true}
        }
        throw e
    }
}

/**
 * Whether the journal lacks the change the state applies, or was rebuilt from: a power cut lost it, or an
 * older copy of the journal was restored. Projecting from such a state would take back what was recorded since.
 */
function isBehind(state: FolderState | null, history: ReadonlySet<ChangeId>): boolean {
    const known = state?.applied ?? state?.basedOn
    return known !== undefined && !history.has(known)
}

export function createPendingChanges(deps: PendingDeps): PendingChanges {
    const {layout, machine, journal, store, project, runner, onStep} = deps
    const {folder} = layout

    const here = async (head: ChangeId, records: Records): Promise<Records> => recordsHere(await partOf(journal, machine, head, records), records)

    /** Where the folder was when the change that it has yet to follow was begun, if a note tells that. */
    async function notedHead(head: ChangeId, history: ReadonlySet<ChangeId>): Promise<ChangeId | undefined> {
        const from = (await readNote(layout.recorded))?.from
        return from !== undefined && from !== head && history.has(from) ? from : undefined
    }

    /** Reads or rebuilds the note of what the tool wrote to the folder. */
    async function currentState(head: ChangeId, changes: readonly Change[]): Promise<FolderState> {
        const {state, isDamaged} = await readState(layout.state)
        const history = new Set(changes.map(({id}) => id))
        await abandonLostNotes(folder, layout.aside, store, () => journal.records(head), history)
        const isLate = isBehind(state, history)
        if (state && !isLate) {
            return state
        }
        const {known, pending, discard} = await recoverRemains(folder, layout.aside, store, head)
        // If the folder is ahead of the journal, it has not still to follow the last change.
        const hints = isLate ? {} : {pending, from: await notedHead(head, history)}
        const rebuilt = {...await rebuildState(folder, {journal, machine}, {head, records: await journal.records(head)}, {known, ...hints}), basedOn: head}
        if (state || isDamaged) {
            // Under a second name, so that until the new state replaces it, it still tells what happened.
            await link(layout.state, `${layout.state}.damaged-${randomUUID()}`)
        }
        await saveState(layout.state, rebuilt)
        await discard()
        return rebuilt
    }

    /** Which files of the folder were recorded by the changes after `applied`. */
    async function recordedSince(applied: ChangeId, changes: readonly Change[]): Promise<RecordedFiles> {
        const old = historyIn(changes, applied)
        const pending = changes.filter(({id}) => !old.has(id))
        const note = await readNote(layout.recorded)
        // The note is about the one change that this machine was to make after the noted head, and about no other.
        const isNoted = note !== null && note.from === applied && pending.length === 1
            && pending[0].machine === machine && pending[0].kind !== 'merge'
        return isNoted ? note.files : NOTHING_RECORDED
    }

    async function followHead(head: ChangeId, records: Records, state: FolderState,
        recorded: RecordedFiles, sound?: ReadonlySet<ContentHash>): Promise<Projection> {
        const part = await partOf(journal, machine, head, records)
        const start = await withRecordedLeaving(folder, state, records, part, recorded)
        // As with noteCurrent, a projection begins from what is on the disk.
        if (start !== state) {
            await saveState(layout.state, start)
        }
        const projection = await project(head, part.of(records), start, recorded, sound)
        onStep('projected')
        await saveState(layout.state, projection.state)
        onStep('state-saved')
        await dropNote(layout.recorded)
        return projection
    }

    /** How many samples that belong here are shown differently since a change, or begin or cease to belong here. */
    async function countAffected(applied: ChangeId, head: ChangeId, records: Records): Promise<number> {
        const before = await journal.records(applied)
        return alteredHere({records: before, part: await partOf(journal, machine, applied, before)},
            {records, part: await partOf(journal, machine, head, records)}).size
    }

    async function settle(): Promise<Settled> {
        const head = await journal.head()
        const changes = await journal.changes()
        const state = await currentState(head, changes)
        const {applied} = state
        if (applied === head) {
            // Left by a change that was never committed, or that the folder has followed.
            await dropNote(layout.recorded)
            const last = await openAside(layout.aside)
            // Stopped while it put audio in place that had arrived late. Files of the owner may be on their way.
            return last && !await isSaved(last, state) ? projectAgain(head, state) : {head, state, finished: null}
        }
        await sweepStaging(runner, layout.staging)
        const records = await journal.records(head)
        const affected = applied === null ? 0 : await countAffected(applied, head, records)
        const recorded = applied === null ? NOTHING_RECORDED : await recordedSince(applied, changes)
        const {state: next, kept, missing} = await followHead(head, records, state, recorded)
        return {head, state: next, finished: {change: head, affected, skipped: [], kept, missing}}
    }

    /** Brings the folder up to date with a head that it has followed already, as far as was not possible then. */
    async function projectAgain(head: ChangeId, state: FolderState): Promise<Settled> {
        await sweepStaging(runner, layout.staging)
        const records = await journal.records(head)
        const {state: next, kept, missing, placed, removed} = await followHead(head, records, state, NOTHING_RECORDED)
        const last = await openAside(layout.aside)
        if (last && !await isSaved(last, next)) {
            // The state came out as it was before, so that nothing else tells that this is done.
            await discardAside(last.dir)
        }
        const written = new Set(placed)
        const affected = [...records.values()].filter(record => {
            const shown = record.deleted ? null : shownAt(record, next)
            // One that the owner had removed is shown as before in the state, but is there again.
            return shown !== null && (shown !== shownAt(record, state) || written.has(record.path))
        }).length
        // What was kept is told also if nothing else was done: the folder is not as it should be.
        const isDone = affected + removed + kept.length > 0
        return {head, state: next, finished: isDone ? {change: head, affected, skipped: [], kept, missing} : null}
    }

    async function finish(): Promise<Followed | null> {
        const {head, state, finished} = await settle()
        if (finished) {
            // It has looked at what the store holds just now.
            return finished
        }
        return await hasLeft(await here(head, await journal.records(head)), state) ? (await projectAgain(head, state)).finished : null
    }

    /**
     * Whether something is left that could be put in order now, or has to be told again. Not if only audio is missing or damaged:
     * looking at the folder brings files back that the owner has removed. The samples are those that belong here.
     */
    async function hasLeft(samples: Records, state: FolderState): Promise<boolean> {
        const live = [...samples.values()]
        const pathOf = new Map(live.map(({id, path: name}) => [id, name]))
        if ([...state.entries].some(([name, {id}]) => pathOf.get(id) !== name)) {
            // A file of a sample that is deleted or does not belong here, or one that is not where its sample belongs.
            return true
        }
        const behind = live.filter(record => shownAt(record, state) !== record.content.hash)
        return (await mapLimited(behind, FILES_AT_ONCE, async ({path: name, content}) => {
            const entry = state.entries.get(name)
            if (entry === undefined ? await isTaken(folder, name) : isEdited(entry)) {
                return true
            }
            // A damaged copy cannot be put in place, so there is nothing to look at the folder for.
            return await store.holds(content) && store.verify(content.hash)
        })).includes(true)
    }

    async function findDamaged(): Promise<ReadonlyMap<LibraryPath, readonly ContentHash[]>> {
        const head = await journal.head()
        const records = await journal.records(head)
        const state = await peekWritten(head, records)
        const samples = await here(head, records)
        const suspects = new Map<LibraryPath, Set<ContentHash>>()
        const suspect = (name: LibraryPath, hash: ContentHash): void => {
            suspects.set(name, (suspects.get(name) ?? new Set()).add(hash))
        }
        for (const record of samples.values()) {
            if (shownAt(record, state) !== record.content.hash) {
                suspect(record.path, record.content.hash)
            }
        }
        for (const [name, entry] of state.entries) {
            const record = samples.get(entry.id)
            if (!isEdited(entry) && record?.content.hash !== entry.hash) {
                suspect(record?.path ?? name, entry.hash)
            }
        }
        const damaged = await damagedOf(store, [...suspects.values()].flatMap(hashes => [...hashes]))
        return new Map([...suspects].map(([name, hashes]): [LibraryPath, readonly ContentHash[]] =>
            [name, [...hashes].filter(hash => damaged.has(hash))]).filter(([, hashes]) => hashes.length > 0))
    }

    async function noteCurrent(state: FolderState, records: Records): Promise<FolderState> {
        const next = await withCurrentFiles(folder, state, records)
        // Saved at once, since a projection has to begin from the state that is on the disk.
        if (next !== state) {
            await saveState(layout.state, next)
        }
        return next
    }

    async function peekState(head: ChangeId, records: Records): Promise<FolderState> {
        return withCurrentFiles(folder, await peekWritten(head, records), records)
    }

    async function peekWritten(head: ChangeId, records: Records): Promise<FolderState> {
        const {state} = await readState(layout.state)
        const history = new Set((await journal.changes()).map(({id}) => id))
        const isLate = isBehind(state, history)
        if (state && !isLate) {
            const last = await peekAside(layout.aside)
            if (!last || !history.has(last.manifest.head) || await isSaved(last, state)) {
                return state
            }
            // Begun but not saved, so that its notes tell what the folder holds. It has yet to be finished.
            return {applied: null, basedOn: head, entries: await peekFolder(folder, last, state.entries)}
        }
        // The same hints that settling will have, so that both come to the same.
        const {known, pending} = await peekRemains(layout.aside, head, history)
        const hints = isLate ? {} : {pending, from: await notedHead(head, history)}
        return rebuildState(folder, {journal, machine}, {head, records}, {known, ...hints})
    }

    return {settle, finish, findDamaged, here, noteCurrent, followHead, peekState}
}
