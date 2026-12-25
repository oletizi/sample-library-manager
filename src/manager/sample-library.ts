import {randomUUID} from "node:crypto"
import {link} from "node:fs/promises"
import path from "node:path"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {CheckReport, checkLibrary} from "@/manager/check"
import {isDeltaUnder, lastSeen} from "@/manager/deltas"
import {ManagerError} from "@/manager/errors"
import {createCloner, createSourceCloner, FileCloner, FreeBytes, sweepStaging} from "@/manager/file-cloner"
import {deviceOf, mapLimited} from "@/manager/files"
import {FolderState, loadState, saveState} from "@/manager/folder-state"
import {OnUnreadable} from "@/manager/folder-scanner"
import {Journal, openJournal} from "@/manager/journal/git-journal"
import {findFolder, Layout, requireLibrary} from "@/manager/layout"
import {InitOptions, makeLibrary} from "@/manager/library-init"
import {LibraryStatus, readStatus} from "@/manager/library-status"
import {withLock} from "@/manager/lock"
import {loadMachine, MachineFile} from "@/manager/machine-file"
import {findClashes, isUnder, pathKey, toLibraryPath} from "@/manager/paths"
import {findNewFiles, requireUnchanged, viewFolder, withSeen} from "@/manager/plan-input"
import {pathTaken, planAdd, planDelete, PlanInput, planMove} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {checkOnce, createProjector, Projection} from "@/manager/projector"
import {planRecord} from "@/manager/record-planner"
import {dropNote, NOTHING_RECORDED, readNote, RecordedFiles, recordedFrom, writeNote} from "@/manager/recorded-files"
import {restoreRecords} from "@/manager/restore"
import {findUndo} from "@/manager/redo-target"
import {abandonLostNotes, rebuildState, recoverRemains} from "@/manager/state-rebuild"
import {
    Change, ChangeId, LibraryPath, Operation, Plan, RecordDelta, SampleDelta, SampleId, SampleRecord, Seen, Skip,
} from "@/manager/types"
import {planRedo, planUndo} from "@/manager/undo-planner"

export interface LogFilter {
    /** Changes to samples that were at or below this path before or after the change. */
    readonly path?: LibraryPath
    /** From this moment on. */
    readonly since?: Date
    /** Before this moment. */
    readonly until?: Date
    readonly limit?: number
    /** Changes made on the machine with this name, whatever the letter case, or this ID. */
    readonly machine?: string
}

/**
 * A sample library on this machine. Every method first checks that the sample folder and its data are there
 * (FOLDER_UNAVAILABLE, NO_LIBRARY). Only `plan`, `apply` and `finishPending` take the lock and change the library
 * or its folder. `check` writes to the library's staging folder and removes that again, and `restore` writes to
 * the folder it is given.
 */
export interface SampleLibrary {
    readonly folder: string
    /**
     * Works out what an operation would do, after finishing any pending change. What that kept or missed is
     * in `status` afterwards, as waiting.
     */
    plan(operation: Operation): Promise<Plan>
    /**
     * Carries out a plan, or refuses with STALE_PLAN if the library or a source has changed since. What fails
     * once the change is recorded gives RECORDED_NOT_APPLIED, with its ID; any other error means that nothing was.
     *
     * The plan's `meta` is recorded as it is. A web server must therefore keep plans on its own side and hand out
     * tokens for them, never take a plan back from a browser.
     */
    apply(plan: Plan): Promise<ApplyResult>
    /** Brings the folder up to date with a recorded change that was interrupted; null if there is none. */
    finishPending(): Promise<ApplyResult | null>
    /** LOCKED if another process keeps changing the library meanwhile. */
    status(): Promise<LibraryStatus>
    /** The live samples, sorted by path; with a path, those at or below it. */
    list(path?: LibraryPath): Promise<readonly SampleRecord[]>
    /** The live samples whose path contains the text, whatever the letter case. */
    find(text: string): Promise<readonly SampleRecord[]>
    /** Newest first. */
    log(filter?: LogFilter): Promise<readonly Change[]>
    /** Takes a full change ID. */
    show(change: ChangeId): Promise<{change: Change; deltas: readonly RecordDelta[]}>
    /**
     * Writes the samples that were live after the change to a new or empty folder outside the library, or
     * nothing if the audio of one of them is missing or damaged.
     */
    restore(change: ChangeId, to: string): Promise<{written: number}>
    /** Verifies the journal, all stored audio and the folder. Can take hours. */
    check(): Promise<CheckReport>
}

export interface ApplyResult {
    /** The head of the journal afterwards. */
    readonly change: ChangeId
    /** How many samples the change concerns. */
    readonly affected: number
    readonly skipped: readonly Skip[]
    /** Paths in the folder that do not hold what the journal has, to protect files of the owner. */
    readonly kept: readonly LibraryPath[]
    /** Paths of samples whose audio the store has lost. They are left as they are until it is back. */
    readonly missing: readonly LibraryPath[]
}

export type ApplyStep = 'stored' | 'noted' | 'committed' | 'projected' | 'state-saved'

export interface LibraryDeps {
    readonly runner: CommandRunner
    readonly now: () => Date
    /** `record` leaves out files modified less than this many milliseconds ago. */
    readonly settleMs: number
    /** Called after each step of a change; tests throw from it. */
    readonly onStep: (step: ApplyStep) => void
    /** How block sharing is measured; the disk's free space unless a test says otherwise. */
    readonly freeBytes?: FreeBytes
}

export const DEFAULT_SETTLE_MS = 5000

const FILES_AT_ONCE = 8
/** For plans that take no files in. */
const NO_SOURCES: ReadonlyMap<string, Seen> = new Map()

interface Parts {
    readonly layout: Layout
    readonly machine: MachineFile
    readonly journal: Journal
    readonly store: BlobStore
    /** Copies within the library's disk. */
    readonly cloner: FileCloner
    readonly project: ReturnType<typeof createProjector>['project']
}

/** The library once nothing is pending. */
interface Settled {
    readonly head: ChangeId
    readonly state: FolderState
    /** What had to be finished, if anything. */
    readonly finished: ApplyResult | null
}

function byPath(a: SampleRecord, b: SampleRecord): number {
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

function isSameName(one: string, other: string): boolean {
    return one.normalize('NFC').toLowerCase() === other.normalize('NFC').toLowerCase()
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

function createLibrary(parts: Parts, deps: LibraryDeps): SampleLibrary {
    const {layout, machine, journal, store, cloner, project} = parts
    const {folder} = layout

    /**
     * Whether the journal lacks the change the state applies, or was rebuilt from: a power cut lost it, or an
     * older copy of the journal was restored. Projecting from such a state would take back what was recorded since.
     */
    function isBehind(state: FolderState | null, history: ReadonlySet<ChangeId>): boolean {
        const known = state?.applied ?? state?.basedOn
        return known !== undefined && !history.has(known)
    }

    /** Reads or rebuilds the note of what the tool wrote to the folder. The caller holds the lock. */
    async function currentState(head: ChangeId): Promise<FolderState> {
        const {state, isDamaged} = await readState(layout.state)
        const history = new Set((await journal.changes()).map(({id}) => id))
        await abandonLostNotes(folder, layout.aside, store, () => journal.records(head), history)
        const isLate = isBehind(state, history)
        if (state && !isLate) {
            return state
        }
        const {known, pending, discard} = await recoverRemains(folder, layout.aside, store, head)
        // If the folder is ahead of the journal, it has not still to follow the last change.
        const rebuilt = {...await rebuildState(folder, journal, await journal.records(head),
            {known, pending: isLate ? undefined : pending}), basedOn: head}
        if (state || isDamaged) {
            // Under a second name, so that until the new state replaces it, it still tells what happened.
            await link(layout.state, `${layout.state}.damaged-${randomUUID()}`)
        }
        await saveState(layout.state, rebuilt)
        await discard()
        return rebuilt
    }

    /** What the changes after `applied` concern, if that is in the history. */
    async function changesSince(applied: ChangeId | null): Promise<{affected: number; recorded: RecordedFiles}> {
        const changes = await journal.changes()
        const index = changes.findIndex(({id}) => id === applied)
        const affected = new Set<SampleId>()
        for (const {id} of changes.slice(0, Math.max(index, 0))) {
            (await journal.deltas(id)).forEach(delta => affected.add(lastSeen(delta).id))
        }
        // The note is about the one change that follows its head.
        const recorded = applied !== null && index === 1 ? await readNote(layout.recorded, applied) : NOTHING_RECORDED
        return {affected: affected.size, recorded}
    }

    /** Brings the folder up to date with the head. */
    async function followHead(head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>, state: FolderState,
        recorded: RecordedFiles): Promise<Projection> {
        const projection = await project(head, records.values(), state, recorded)
        deps.onStep('projected')
        await saveState(layout.state, projection.state)
        deps.onStep('state-saved')
        await dropNote(layout.recorded)
        return projection
    }

    async function settle(): Promise<Settled> {
        const head = await journal.head()
        const state = await currentState(head)
        if (state.applied === head) {
            // Left by a change that was never committed, or that the folder has followed.
            await dropNote(layout.recorded)
            return {head, state, finished: null}
        }
        await sweepStaging(deps.runner, layout.staging)
        const {affected, recorded} = await changesSince(state.applied)
        const {state: next, kept, missing} = await followHead(head, await journal.records(head), state, recorded)
        return {head, state: next, finished: {change: head, affected, skipped: [], kept, missing}}
    }

    async function findChange(id: ChangeId): Promise<Change> {
        const change = (await journal.changes()).find(other => other.id === id)
        if (!change) {
            throw new ManagerError('NOT_FOUND', `There is no change ${JSON.stringify(id)}`, [id])
        }
        return change
    }

    async function planFor(operation: Operation, {head, state}: Settled): Promise<Plan> {
        const view = await viewFolder(folder, state, deps.now(), deps.settleMs)
        const input: PlanInput = {
            head, records: await journal.records(head), machine: machine.id, scan: view.scan, newId: randomUUID,
        }
        switch (operation.kind) {
            case 'move':
                return withSeen(planMove(operation, input), NO_SOURCES)
            case 'delete':
                return withSeen(planDelete(operation, input), NO_SOURCES)
            case 'add': {
                const files = await findNewFiles(operation.sources, layout)
                return withSeen(planAdd(operation, input, folder, files), new Map(files.map(f => [f.source, f.seen])))
            }
            case 'record': {
                const {scan: {edited, unknown}, fileAt, settling} = view
                const sourceOf = (name: LibraryPath): string => path.join(folder, fileAt(name).name)
                const seen = [...edited.map(edit => edit.path), ...unknown].map(name => [sourceOf(name), fileAt(name)] as const)
                return withSeen(planRecord(operation, input, sourceOf, settling), new Map(seen))
            }
            case 'undo': {
                const {id, kind} = await findChange(operation.change)
                if (kind === 'init') {
                    throw new ManagerError('NOTHING_TO_DO',
                        'The start of the library cannot be undone', [id])
                }
                return withSeen(planUndo(operation, input, await journal.deltas(id)), NO_SOURCES)
            }
            case 'redo': {
                const wanted = operation.path === undefined ? undefined : toLibraryPath(operation.path)
                const change = await findUndo(
                    await findChange(operation.change), wanted, await journal.changes(), id => journal.deltas(id))
                return withSeen(planRedo(operation, input, {change, deltas: await journal.deltas(change.id)}), NO_SOURCES)
            }
        }
    }

    /** Refuses a result that no folder can hold, wherever the plan came from. */
    function requireNoClashes(records: ReadonlyMap<SampleId, SampleRecord>, {deltas, ingests}: Plan): void {
        const result = new Map<SampleId, SampleRecord>(records)
        deltas.forEach(({after}) => result.set(after.id, after))
        // Only the paths count here.
        ingests.forEach(({record}) => result.set(record.id, {...record, content: {hash: '', size: 0}}))
        const clashes = findClashes(result.values())
        if (clashes.length > 0) {
            throw pathTaken([...new Set(clashes.flat())])
        }
    }

    /** Refuses a record without sound audio, which is read for that. */
    async function requireContent(records: ReadonlyMap<SampleId, SampleRecord>, deltas: readonly SampleDelta[]): Promise<void> {
        const needed = deltas.map(({after}) => after).filter(({id, content, deleted}) => {
            const current = records.get(id)
            return !current || current.content.hash !== content.hash || (current.deleted && !deleted)
        })
        const isSound = checkOnce(store)
        const stored = await mapLimited(needed, FILES_AT_ONCE,
            async ({content}) => await store.holds(content) && isSound(content.hash))
        const lacking = needed.filter((_, index) => !stored[index]).map(record => record.path)
        if (lacking.length > 0) {
            throw new ManagerError('MISSING_CONTENT', `The store lacks the audio of ${lacking.length} samples, such as `
                + JSON.stringify(lacking[0]), lacking)
        }
    }

    /** Stores what the plan brings in. Returns the records for it, and which files of the folder it was. */
    async function takeIn({ingests}: Plan): Promise<{added: SampleRecord[]; recorded: RecordedFiles}> {
        await requireUnchanged(ingests)
        const contents = await store.ingest(ingests.map(({source}) => source))
        // Again, since a file may have been half written when it was copied.
        await requireUnchanged(ingests)
        return {
            added: ingests.map(({record}, index) => ({...record, content: contents[index]})),
            recorded: recordedFrom(folder, ingests, contents),
        }
    }

    /** Calls `onRecorded` as soon as the change is in the journal. */
    async function applyLocked(plan: Plan, onRecorded: (change: ChangeId) => void): Promise<ApplyResult> {
        const {head, state, finished} = await settle()
        if (plan.expectedHead !== head) {
            throw new ManagerError('STALE_PLAN',
                'The library has changed since the plan was made; plan again', [plan.expectedHead])
        }
        const {deltas, ingests, skipped, meta} = plan
        const earlier = finished ?? {kept: [], missing: []}
        if (deltas.length + ingests.length === 0) {
            return {change: head, affected: 0, skipped, kept: earlier.kept, missing: earlier.missing}
        }
        const records = await journal.records(head)
        requireNoClashes(records, plan)
        await requireContent(records, deltas)
        await sweepStaging(deps.runner, layout.staging)
        const {added, recorded} = await takeIn(plan)
        const changed = [...deltas.map(({after}) => after), ...added]
        deps.onStep('stored')
        // Until the folder has followed, this alone tells which of its files the change recorded.
        await writeNote(layout.recorded, head, recorded)
        deps.onStep('noted')

        const change = await journal.commit(head, meta, {records: changed, conflicts: new Map()})
        onRecorded(change)
        deps.onStep('committed')

        const result = new Map(records)
        changed.forEach(record => result.set(record.id, record))
        const {kept, missing} = await followHead(change, result, state, recorded)
        return {
            change, affected: changed.length, skipped,
            kept: [...new Set([...earlier.kept, ...kept])], missing: [...new Set([...earlier.missing, ...missing])],
        }
    }

    async function locked<T>(purpose: string, work: () => Promise<T>): Promise<T> {
        await requireLibrary(layout)
        return withLock(layout.lock, purpose, work)
    }

    async function apply(plan: Plan): Promise<ApplyResult> {
        const recorded: ChangeId[] = []
        try {
            return await locked(plan.meta.summary, () => applyLocked(plan, change => recorded.push(change)))
        } catch (e) {
            const [change] = recorded
            if (change === undefined) {
                throw e
            }
            throw new ManagerError('RECORDED_NOT_APPLIED', `Change ${change.slice(0, 10)} is recorded, but the sample `
                + 'folder may not be up to date with it yet. The next add, mv, rm, record, undo or redo finishes that',
                [e instanceof Error ? e.message : String(e), ...e instanceof ManagerError ? e.details : []], change)
        }
    }

    async function liveSamples(isWanted: (record: SampleRecord) => boolean): Promise<readonly SampleRecord[]> {
        await requireLibrary(layout)
        return [...(await journal.records()).values()].filter(record => !record.deleted && isWanted(record)).sort(byPath)
    }

    /** What the tool last wrote to the folder, for reading only: a lost note is rebuilt but not saved. */
    async function peekState(head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>,
        onUnreadable?: OnUnreadable): Promise<FolderState> {
        const {state} = await readState(layout.state)
        const isLate = isBehind(state, new Set((await journal.changes()).map(({id}) => id)))
        return state && !isLate ? state : rebuildState(folder, journal, records,
            {onUnreadable, ...isLate ? {} : {pending: head}})
    }

    async function status(): Promise<LibraryStatus> {
        await requireLibrary(layout)
        return readStatus(layout, journal, store, peekState)
    }

    async function log(filter: LogFilter = {}): Promise<readonly Change[]> {
        await requireLibrary(layout)
        const {since, until, limit = Infinity, machine: wantedMachine} = filter
        const wanted = filter.path === undefined ? undefined : toLibraryPath(filter.path)
        const found: Change[] = []
        for (const change of await journal.changes()) {
            if (found.length >= limit) {
                break
            }
            if ((since && change.at < since) || (until && change.at >= until)) {
                continue
            }
            if (wantedMachine !== undefined && change.machine !== wantedMachine
                && !isSameName(change.machineName, wantedMachine)) {
                continue
            }
            if (wanted === undefined || (await journal.deltas(change.id)).some(delta => isDeltaUnder(delta, wanted))) {
                found.push(change)
            }
        }
        return found
    }

    return {
        folder, status, log, apply,
        plan: operation => locked(`planning ${operation.kind}`, async () => planFor(operation, await settle())),
        finishPending: () => locked('finishing a change', async () => (await settle()).finished),
        list: async name => {
            const wanted = name === undefined || name === '' ? '' : toLibraryPath(name)
            return liveSamples(record => isUnder(record.path, wanted))
        },
        find: text => liveSamples(record => pathKey(record.path).includes(pathKey(text))),
        show: async id => {
            await requireLibrary(layout)
            const change = await findChange(id)
            return {change, deltas: await journal.deltas(id)}
        },
        restore: async (change, to) => {
            await requireLibrary(layout)
            const records = [...(await journal.records(change)).values()].filter(record => !record.deleted)
            return restoreRecords(records, to, {layout, store, cloner, runner: deps.runner, deviceOf})
        },
        check: async () => {
            await requireLibrary(layout)
            return checkLibrary({layout, journal, store, runner: deps.runner, sharesBlocks: machine.sharesBlocks,
                freeBytes: deps.freeBytes, readState: peekState})
        },
    }
}

/** Opens the library of a sample folder. Changes nothing, even if a change is pending. */
export async function openLibrary(folder: string, deps: LibraryDeps): Promise<SampleLibrary> {
    const layout = await findFolder(folder)
    await requireLibrary(layout)
    const machine = await loadMachine(layout.machine)
    const journal = await openJournal(deps.runner, layout.journal, machine, deps.now)
    const cloner = createCloner(deps.runner, machine.sharesBlocks)
    const {aside, staging} = layout
    const sources = createSourceCloner({within: cloner, across: createCloner(deps.runner, false), deviceOf})
    const store = createBlobStore({dir: layout.store, staging, cloner: sources})
    const {project} = createProjector({folder: layout.folder, aside, staging, store, cloner})
    return createLibrary({layout, machine, journal, store, cloner, project}, deps)
}

/** Makes a library from an existing folder, which is only read, and opens it. */
export async function initLibrary(folder: string, options: InitOptions, deps: LibraryDeps): Promise<SampleLibrary> {
    const layout = await makeLibrary(folder, options, deps.runner, deps.now, deps.freeBytes)
    return openLibrary(layout.folder, deps)
}
