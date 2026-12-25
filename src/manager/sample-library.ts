import {randomUUID} from "node:crypto"
import {link, readdir, stat} from "node:fs/promises"
import path from "node:path"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {createCloner, createSourceCloner, removeCopies} from "@/manager/file-cloner"
import {errorCode, mapLimited} from "@/manager/files"
import {FolderScan, scanFolder} from "@/manager/folder-scanner"
import {FolderState, loadState, saveState} from "@/manager/folder-state"
import {Journal, openJournal} from "@/manager/git-journal"
import {findFolder, Layout, requireLibrary} from "@/manager/layout"
import {InitOptions, makeLibrary} from "@/manager/library-init"
import {withLock} from "@/manager/lock"
import {loadMachine} from "@/manager/machine-file"
import {findClashes, isUnder, pathKey, toLibraryPath} from "@/manager/paths"
import {findNewFiles, requireUnchanged, viewFolder, withSeen} from "@/manager/plan-input"
import {pathTaken, planAdd, planDelete, PlanInput, planMove} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {createProjector} from "@/manager/projector"
import {planRecord} from "@/manager/record-planner"
import {abandonLostNotes, rebuildState, recoverRemains} from "@/manager/state-rebuild"
import {
    Change, ChangeId, ContentHash, LibraryPath, Operation, Plan, RecordDelta, SampleId, SampleRecord, Skip,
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
}

/**
 * A sample library on this machine. Every method first checks that the sample folder and its data are there
 * (FOLDER_UNAVAILABLE, NO_LIBRARY). Only `plan`, `apply` and `finishPending` take the lock and write.
 */
export interface SampleLibrary {
    readonly folder: string
    /** Works out what an operation would do, after finishing any pending change. */
    plan(operation: Operation): Promise<Plan>
    /** Carries out a plan, or refuses with STALE_PLAN if the library or a source has changed since. */
    apply(plan: Plan): Promise<ApplyResult>
    /** Brings the folder up to date with a recorded change that was interrupted; null if there is none. */
    finishPending(): Promise<ApplyResult | null>
    status(): Promise<LibraryStatus>
    /** The live samples, sorted by path; with a path, those at or below it. */
    list(path?: LibraryPath): Promise<readonly SampleRecord[]>
    /** The live samples whose path contains the text, whatever the letter case. */
    find(text: string): Promise<readonly SampleRecord[]>
    /** Newest first. */
    log(filter?: LogFilter): Promise<readonly Change[]>
    /** Takes a full change ID. */
    show(change: ChangeId): Promise<{change: Change; deltas: readonly RecordDelta[]}>
}

export interface ApplyResult {
    /** The head of the journal afterwards. */
    readonly change: ChangeId
    /** How many samples the change concerns. */
    readonly affected: number
    readonly skipped: readonly Skip[]
    /** Paths in the folder that do not hold what the journal has, to protect files of the owner. */
    readonly kept: readonly LibraryPath[]
}

export interface LibraryStatus {
    readonly head: ChangeId
    /** How many live samples there are, and their total size. */
    readonly samples: number
    readonly bytes: number
    /** Whether the folder has yet to follow the journal. Until it has, the scan compares with the older state. */
    readonly pending: boolean
    readonly scan: FolderScan
}

export type ApplyStep = 'stored' | 'committed' | 'projected' | 'state-saved'

export interface LibraryDeps {
    readonly runner: CommandRunner
    readonly now: () => Date
    /** `record` leaves out files modified less than this many milliseconds ago. */
    readonly settleMs: number
    /** Called after each step of a change; tests throw from it. */
    readonly onStep: (step: ApplyStep) => void
}

export const DEFAULT_SETTLE_MS = 5000

const FILES_AT_ONCE = 8

interface Parts {
    readonly layout: Layout
    readonly machineId: string
    readonly journal: Journal
    readonly store: BlobStore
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

/** The contents that a change of kind 'edit' brought in. */
function broughtIn(deltas: readonly RecordDelta[]): ContentHash[] {
    return deltas.filter(({before, after}) => before?.content.hash !== after.content.hash)
        .map(({after}) => after.content.hash)
}

function createLibrary(parts: Parts, deps: LibraryDeps): SampleLibrary {
    const {layout, machineId, journal, store, project} = parts
    const {folder} = layout

    /**
     * Whether the journal lacks the change the state applies: a power cut lost it, or an older copy of the
     * journal was restored. Projecting from such a state would take back what was recorded since.
     */
    function isBehind(state: FolderState | null, history: ReadonlySet<ChangeId>): boolean {
        return state !== null && state.applied !== null && !history.has(state.applied)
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
        const rebuilt = await rebuildState(folder, journal, await journal.records(head),
            {known, pending: isLate ? undefined : pending})
        if (state || isDamaged) {
            // Under a second name, so that until the new state replaces it, it still tells what happened.
            await link(layout.state, `${layout.state}.damaged-${randomUUID()}`)
        }
        await saveState(layout.state, rebuilt)
        await discard()
        return rebuilt
    }

    /** What the changes after `applied` concern, or only the last change if that is not in the history. */
    async function changesSince(applied: ChangeId | null): Promise<{affected: number; recorded: Set<ContentHash>}> {
        const changes = await journal.changes()
        const index = changes.findIndex(({id}) => id === applied)
        const affected = new Set<SampleId>()
        const recorded = new Set<ContentHash>()
        for (const {id, kind} of changes.slice(0, index === -1 ? 1 : index)) {
            const deltas = await journal.deltas(id)
            if (index !== -1) {
                deltas.forEach(({after}) => affected.add(after.id))
            }
            if (kind === 'edit') {
                broughtIn(deltas).forEach(hash => recorded.add(hash))
            }
        }
        return {affected: affected.size, recorded}
    }

    /** Brings the folder up to date with the head. Its kept paths are the result. */
    async function followHead(head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>, state: FolderState,
        recorded: ReadonlySet<ContentHash>): Promise<{state: FolderState; kept: readonly LibraryPath[]}> {
        const projection = await project(head, records.values(), state, recorded)
        deps.onStep('projected')
        await saveState(layout.state, projection.state)
        deps.onStep('state-saved')
        return projection
    }

    async function settle(): Promise<Settled> {
        const head = await journal.head()
        const state = await currentState(head)
        if (state.applied === head) {
            return {head, state, finished: null}
        }
        const {affected, recorded} = await changesSince(state.applied)
        const {state: next, kept} = await followHead(head, await journal.records(head), state, recorded)
        return {head, state: next, finished: {change: head, affected, skipped: [], kept}}
    }

    async function findChange(id: ChangeId): Promise<Change> {
        const change = (await journal.changes()).find(other => other.id === id)
        if (!change) {
            throw new ManagerError('NOT_FOUND', `There is no change ${JSON.stringify(id)}`, [id])
        }
        return change
    }

    /** The undo that a redo reverses: the one named, or the latest one of the change named. */
    async function findUndo(id: ChangeId): Promise<Change> {
        const change = await findChange(id)
        const undo = change.kind === 'undo' ? change
            : (await journal.changes()).find(({kind, target}) => kind === 'undo' && target === id)
        if (!undo) {
            throw new ManagerError('NOT_FOUND', `Change ${id} was not undone, so there is nothing to redo`, [id])
        }
        return undo
    }

    async function planFor(operation: Operation, {head, state}: Settled): Promise<Plan> {
        const view = await viewFolder(folder, state, deps.now(), deps.settleMs)
        const input: PlanInput = {
            head, records: await journal.records(head), machine: machineId, scan: view.scan, newId: randomUUID,
        }
        switch (operation.kind) {
            case 'move':
                return planMove(operation, input)
            case 'delete':
                return planDelete(operation, input)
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
                        'The first import cannot be undone: that would empty the library', [id])
                }
                return planUndo(operation, input, await journal.deltas(id))
            }
            case 'redo': {
                const change = await findUndo(operation.change)
                return planRedo(operation, input, {change, deltas: await journal.deltas(change.id)})
            }
        }
    }

    /** What an interrupted ingest left there. Nobody else is using it while the lock is held. */
    async function sweepStaging(): Promise<void> {
        let names: string[]
        try {
            names = await readdir(layout.staging)
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                return
            }
            throw e
        }
        for (const name of names) {
            await removeCopies(deps.runner, path.join(layout.staging, name))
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

    /** Refuses a record without audio. */
    async function requireContent(records: ReadonlyMap<SampleId, SampleRecord>, deltas: readonly RecordDelta[]): Promise<void> {
        const needed = deltas.map(({after}) => after).filter(({id, content, deleted}) => {
            const current = records.get(id)
            return !current || current.content.hash !== content.hash || (current.deleted && !deleted)
        })
        const stored = await mapLimited(needed, FILES_AT_ONCE, ({content}) => store.has(content.hash))
        const lacking = needed.filter((_, index) => !stored[index]).map(record => record.path)
        if (lacking.length > 0) {
            throw new ManagerError('MISSING_CONTENT', `The store lacks the audio of ${lacking.length} samples, such as `
                + JSON.stringify(lacking[0]), lacking)
        }
    }

    /** Stores what the plan brings in and returns the records for it. */
    async function takeIn({ingests}: Plan): Promise<SampleRecord[]> {
        await requireUnchanged(ingests)
        const contents = await store.ingest(ingests.map(({source}) => source))
        // Again, since a file may have been half written when it was copied.
        await requireUnchanged(ingests)
        return ingests.map(({record}, index) => ({...record, content: contents[index]}))
    }

    async function applyLocked(plan: Plan): Promise<ApplyResult> {
        const {head, state} = await settle()
        if (plan.expectedHead !== head) {
            throw new ManagerError('STALE_PLAN',
                'The library has changed since the plan was made; plan again', [plan.expectedHead])
        }
        const {deltas, ingests, skipped, meta} = plan
        if (deltas.length + ingests.length === 0) {
            return {change: head, affected: 0, skipped, kept: []}
        }
        const records = await journal.records(head)
        requireNoClashes(records, plan)
        await requireContent(records, deltas)
        await sweepStaging()
        const changed = [...deltas.map(({after}) => after), ...await takeIn(plan)]
        deps.onStep('stored')

        const change = await journal.commit(head, meta, changed)
        deps.onStep('committed')

        const result = new Map(records)
        changed.forEach(record => result.set(record.id, record))
        const recorded = new Set(meta.kind === 'edit' ? changed.map(record => record.content.hash) : [])
        const {kept} = await followHead(change, result, state, recorded)
        return {change, affected: changed.length, skipped, kept}
    }

    async function locked<T>(purpose: string, work: () => Promise<T>): Promise<T> {
        await requireLibrary(layout)
        return withLock(layout.lock, purpose, work)
    }

    async function liveSamples(isWanted: (record: SampleRecord) => boolean): Promise<readonly SampleRecord[]> {
        await requireLibrary(layout)
        return [...(await journal.records()).values()].filter(record => !record.deleted && isWanted(record)).sort(byPath)
    }

    async function status(): Promise<LibraryStatus> {
        await requireLibrary(layout)
        const head = await journal.head()
        const records = await journal.records(head)
        const live = [...records.values()].filter(record => !record.deleted)
        const {state: saved} = await readState(layout.state)
        const isLate = isBehind(saved, new Set((await journal.changes()).map(({id}) => id)))
        const state = saved && !isLate ? saved
            : await rebuildState(folder, journal, records, isLate ? {} : {pending: head})
        return {
            head, samples: live.length, bytes: live.reduce((sum, {content}) => sum + content.size, 0),
            pending: state.applied !== head, scan: await scanFolder(folder, state),
        }
    }

    async function log(filter: LogFilter = {}): Promise<readonly Change[]> {
        await requireLibrary(layout)
        const {since, until, limit = Infinity} = filter
        const wanted = filter.path === undefined ? undefined : toLibraryPath(filter.path)
        const found: Change[] = []
        for (const change of await journal.changes()) {
            if (found.length >= limit) {
                break
            }
            if ((since && change.at < since) || (until && change.at >= until)) {
                continue
            }
            if (wanted === undefined || (await journal.deltas(change.id)).some(({before, after}) =>
                isUnder(after.path, wanted) || (before !== null && isUnder(before.path, wanted)))) {
                found.push(change)
            }
        }
        return found
    }

    return {
        folder, status, log,
        plan: operation => locked(`planning ${operation.kind}`, async () => planFor(operation, await settle())),
        apply: plan => locked(plan.meta.summary, () => applyLocked(plan)),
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
    }
}

/** Opens the library of a sample folder. Changes nothing, even if a change is pending. */
export async function openLibrary(folder: string, deps: LibraryDeps): Promise<SampleLibrary> {
    const layout = await findFolder(folder)
    await requireLibrary(layout)
    const machine = await loadMachine(layout.machine)
    const journal = await openJournal(deps.runner, layout.journal, machine)
    const cloner = createCloner(deps.runner, machine.sharesBlocks)
    const {aside, staging} = layout
    const sources = createSourceCloner({
        within: cloner, across: createCloner(deps.runner, false), deviceOf: async file => (await stat(file)).dev,
    })
    const store = createBlobStore({dir: layout.store, staging, cloner: sources})
    const {project} = createProjector({folder: layout.folder, aside, staging, store, cloner})
    return createLibrary({layout, machineId: machine.id, journal, store, project}, deps)
}

/** Makes a library from an existing folder, which is only read, and opens it. */
export async function initLibrary(folder: string, options: InitOptions, deps: LibraryDeps): Promise<SampleLibrary> {
    const layout = await makeLibrary(folder, options, deps.runner)
    return openLibrary(layout.folder, deps)
}
