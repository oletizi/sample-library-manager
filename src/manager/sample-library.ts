import {randomUUID} from "node:crypto"
import path from "node:path"
import {isDeepStrictEqual} from "node:util"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {CheckReport, checkLibrary} from "@/manager/check"
import {copiedSampleAt, isConflictUnder, resolveUnder} from "@/manager/conflicts"
import {isDeltaUnder, lastSeen} from "@/manager/deltas"
import {ManagerError} from "@/manager/errors"
import {createCloner, createSourceCloner, FileCloner, FreeBytes, sweepStaging} from "@/manager/file-cloner"
import {deviceOf, mapLimited} from "@/manager/files"
import {Journal, openJournal} from "@/manager/journal/git-journal"
import {findFolder, Layout, requireLibrary} from "@/manager/layout"
import {InitOptions, makeLibrary} from "@/manager/library-init"
import {LibraryStatus, readStatus} from "@/manager/library-status"
import {withLock} from "@/manager/lock"
import {loadMachine, MachineFile} from "@/manager/machine-file"
import {MergedHistory, mergeHistory} from "@/manager/merge/history-merger"
import {settleChange} from "@/manager/merge/settle"
import {Shown, ShownDelta} from "@/manager/merge/types"
import {findClashes, isUnder, pathKey, toLibraryPath} from "@/manager/paths"
import {ApplyResult, ApplyStep, countAltered, createPendingChanges, Settled} from "@/manager/pending-changes"
import {findNewFiles, requireUnchanged, viewFolder, withSeen} from "@/manager/plan-input"
import {pathTaken, planAdd, planDelete, PlanInput, planMove, planResolve} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {checkOnce, createProjector, Projector} from "@/manager/projector"
import {planRecord} from "@/manager/record-planner"
import {NOTHING_RECORDED, RecordedFiles, recordedFrom, writeNote} from "@/manager/recorded-files"
import {restoreRecords} from "@/manager/restore"
import {findUndo} from "@/manager/redo-target"
import {
    Change, ChangeId, LibraryPath, Operation, Plan, RecordDelta, SampleDelta, SampleId, SampleRecord, Seen, Skip,
} from "@/manager/types"
import {planRedo, planUndo} from "@/manager/undo-planner"

export type {ApplyResult, ApplyStep} from "@/manager/pending-changes"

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
 * (FOLDER_UNAVAILABLE, NO_LIBRARY). Only `plan`, `apply`, `mergeFrom` and `finishPending` take the lock and change
 * the library or its folder. `check` writes to the library's staging folder and removes that again, and `restore` writes to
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
    /**
     * Takes in what another machine has recorded, given the folder of its journal and its ID, and brings the folder
     * up to date. If the journal is JOURNAL_REFUSED, nothing at all has changed. What fails once the head has moved gives
     * RECORDED_NOT_APPLIED, as with `apply`. No audio is fetched: what the store lacks is in `missing`.
     */
    mergeFrom(journal: string, machine: string): Promise<MergeResult>
    /** Brings the folder up to date with a recorded change that was interrupted; null if there is none. */
    finishPending(): Promise<ApplyResult | null>
    /** LOCKED if another process keeps changing the library meanwhile. */
    status(): Promise<LibraryStatus>
    /** The live samples, sorted by path; with a path, those at or below it. */
    list(path?: LibraryPath): Promise<readonly SampleRecord[]>
    /** The live samples whose path contains the text, whatever the letter case. */
    find(text: string): Promise<readonly SampleRecord[]>
    /**
     * Newest first. With a path, without merges: the changes that they brought are listed themselves. The path of a
     * conflict copy, which has no changes of its own, gives those of the sample that it is a copy of.
     */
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

/** What a merge did; `change` is the head afterwards, and `affected` counts what is shown differently since. */
export interface MergeResult extends ApplyResult {
    /** With 'nothing-new' the library is as it was. With 'forwarded' it had no changes that the other one lacked. */
    readonly merged: MergedHistory['result']
}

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
const NOTHING_LEFT: Pick<ApplyResult, 'kept' | 'missing'> = {kept: [], missing: []}
/** For plans that take no files in. */
const NO_SOURCES: ReadonlyMap<string, Seen> = new Map()

interface Parts {
    readonly layout: Layout
    readonly machine: MachineFile
    readonly journal: Journal
    readonly store: BlobStore
    /** Copies within the library's disk. */
    readonly cloner: FileCloner
    readonly project: Projector['project']
}

function byPath(a: SampleRecord, b: SampleRecord): number {
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

function union(some: readonly LibraryPath[], others: readonly LibraryPath[]): readonly LibraryPath[] {
    return [...new Set([...some, ...others])]
}

function isSameName(one: string, other: string): boolean {
    return one.normalize('NFC').toLowerCase() === other.normalize('NFC').toLowerCase()
}

function createLibrary(parts: Parts, deps: LibraryDeps): SampleLibrary {
    const {layout, machine, journal, store, cloner, project} = parts
    const {folder} = layout
    const {settle, noteCurrent, followHead, peekState} = createPendingChanges(
        {layout, machine: machine.id, journal, store, project, runner: deps.runner, onStep: deps.onStep})

    async function findChange(id: ChangeId): Promise<Change> {
        const change = (await journal.changes()).find(other => other.id === id)
        if (!change) {
            throw new ManagerError('NOT_FOUND', `There is no change ${JSON.stringify(id)}`, [id])
        }
        return change
    }

    async function planFor(operation: Operation, {head, state}: Settled): Promise<Plan> {
        const records = await journal.records(head)
        const view = await viewFolder(folder, await noteCurrent(state, records), deps.now(), deps.settleMs)
        const input: PlanInput = {
            head, records, machine: machine.id, scan: view.scan, newId: randomUUID,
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
                if (kind === 'merge') {
                    throw new ManagerError('NOTHING_TO_DO',
                        'A merge cannot be undone. Undo the changes that it brought instead', [id])
                }
                if (kind === 'resolve') {
                    throw new ManagerError('NOTHING_TO_DO', 'Settling conflicts altered no sample, so there is nothing to '
                        + 'undo, and the conflict cannot be reopened. To choose another version, name or place, use rm and mv', [id])
                }
                return withSeen(planUndo(operation, input, await journal.deltas(id)), NO_SOURCES)
            }
            case 'redo': {
                const wanted = operation.path === undefined ? undefined : toLibraryPath(operation.path)
                const change = await findUndo(
                    await findChange(operation.change), wanted, await journal.changes(), id => journal.deltas(id))
                return withSeen(planRedo(operation, input, {change, deltas: await journal.deltas(change.id)}), NO_SOURCES)
            }
            case 'resolve':
                return withSeen(planResolve(operation, input, await journal.conflicts(head)), NO_SOURCES)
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

    /** What to record for a plan. A resolve that would not end just what its plan tells is refused, as it is final. */
    function settledFor({operation, meta, settles: planned}: Plan, before: Shown, changed: readonly SampleRecord[]): ShownDelta {
        if (operation.kind !== 'resolve') {
            return settleChange(before, changed)
        }
        const {changed: settled, settles} = resolveUnder(before, operation.path)
        if (![planned, meta.settled].every(told => isDeepStrictEqual(told, settles))) {
            throw new ManagerError('STALE_PLAN', 'The plan does not tell which conflicts it would settle; plan again')
        }
        return settled
    }

    /** Calls `onRecorded` as soon as the change is in the journal. */
    async function applyLocked(plan: Plan, onRecorded: (change: ChangeId) => void): Promise<ApplyResult> {
        const {head, state, finished} = await settle()
        if (plan.expectedHead !== head) {
            throw new ManagerError('STALE_PLAN',
                'The library has changed since the plan was made; plan again', [plan.expectedHead])
        }
        const {operation, deltas, ingests, skipped, meta} = plan
        const earlier = finished ?? NOTHING_LEFT
        if (operation.kind !== 'resolve' && deltas.length + ingests.length === 0) {
            return {change: head, affected: 0, skipped, kept: earlier.kept, missing: earlier.missing}
        }
        const records = await journal.records(head)
        requireNoClashes(records, plan)
        await requireContent(records, deltas)
        const current = await noteCurrent(state, records)
        await sweepStaging(deps.runner, layout.staging)
        const {added, recorded} = await takeIn(plan)
        const changed = [...deltas.map(({after}) => after), ...added]
        deps.onStep('stored')
        // Until the folder has followed, this alone tells which of its files the change recorded.
        await writeNote(layout.recorded, head, recorded)
        deps.onStep('noted')

        // Read at the head that the commit expects, so that no conflict is passed over.
        const settled = settledFor(plan, {records, conflicts: await journal.conflicts(head)}, changed)
        const change = await journal.commit(head, meta, settled)
        onRecorded(change)
        deps.onStep('committed')

        const result = new Map(records)
        settled.records.forEach(record => result.set(record.id, record))
        const {kept, missing} = await followHead(change, result, current, recorded)
        return {
            change, affected: changed.length, skipped,
            kept: union(earlier.kept, kept), missing: union(earlier.missing, missing),
        }
    }

    /** Takes in another machine's history, or tells whose was refused. */
    async function receive(from: string, sender: string): Promise<ChangeId> {
        try {
            return await journal.receive(from, sender)
        } catch (e) {
            if (!(e instanceof ManagerError) || e.code !== 'JOURNAL_REFUSED') {
                throw e
            }
            const name = (await journal.changes()).find(change => change.machine === sender)?.machineName
            const whose = name === undefined ? `the machine ${sender}` : `the machine ${JSON.stringify(name)}`
            throw new ManagerError(e.code, `The changes of ${whose} were refused, and nothing was changed here. ${e.message}`, e.details)
        }
    }

    /** Calls `onRecorded` as soon as the head has moved. */
    async function mergeLocked(from: string, sender: string, onRecorded: (change: ChangeId) => void): Promise<MergeResult> {
        // First of all, so that a journal that is refused leaves everything as it was, even what is pending.
        const theirs = await receive(from, sender)
        deps.onStep('stored')
        const {head, state, finished} = await settle()
        const earlier = finished ?? NOTHING_LEFT
        if (await journal.contains(head, theirs)) {
            return {change: head, affected: 0, skipped: [], kept: earlier.kept, missing: earlier.missing, merged: 'nothing-new'}
        }
        await sweepStaging(deps.runner, layout.staging)
        const before = await journal.records(head)
        const current = await noteCurrent(state, before)
        // It records no files, but it tells where the folder was if its state is lost before it has followed.
        await writeNote(layout.recorded, head, NOTHING_RECORDED)
        deps.onStep('noted')

        const {head: change, result} = await mergeHistory(journal, theirs,
            {version: 1, kind: 'merge', machine: machine.id, summary: 'Merge the changes of another machine', from: sender})
        onRecorded(change)
        deps.onStep('committed')

        const records = await journal.records(change)
        const {kept, missing} = await followHead(change, records, current, NOTHING_RECORDED)
        return {
            change, affected: countAltered(before, records), skipped: [],
            kept: union(earlier.kept, kept), missing: union(earlier.missing, missing), merged: result,
        }
    }

    async function locked<T>(purpose: string, work: () => Promise<T>): Promise<T> {
        await requireLibrary(layout)
        return withLock(layout.lock, purpose, work)
    }

    /** Does work that records a change, and tells a failure after that from one before it. */
    async function recording<T>(purpose: string,
        work: (onRecorded: (change: ChangeId) => void) => Promise<T>): Promise<T> {
        const recorded: ChangeId[] = []
        try {
            return await locked(purpose, () => work(change => recorded.push(change)))
        } catch (e) {
            const [change] = recorded
            if (change === undefined) {
                throw e
            }
            const cause = e instanceof Error ? e.message : String(e)
            throw new ManagerError('RECORDED_NOT_APPLIED', `Change ${change.slice(0, 10)} is recorded, but the sample `
                + `folder may not be up to date with it yet, because of this: ${cause}. The next add, mv, rm, record, undo, redo `
                + 'or resolve finishes that. If the cause is still there, those fail too, so remove it first',
                [cause, ...e instanceof ManagerError ? e.details : []], change)
        }
    }

    async function liveSamples(isWanted: (record: SampleRecord) => boolean): Promise<readonly SampleRecord[]> {
        await requireLibrary(layout)
        return [...(await journal.records()).values()].filter(record => !record.deleted && isWanted(record)).sort(byPath)
    }

    async function status(): Promise<LibraryStatus> {
        await requireLibrary(layout)
        return readStatus(layout, journal, store, peekState)
    }

    async function log(filter: LogFilter = {}): Promise<readonly Change[]> {
        await requireLibrary(layout)
        const {since, until, limit = Infinity, machine: wantedMachine} = filter
        const wanted = filter.path === undefined ? undefined : toLibraryPath(filter.path)
        const copied = wanted === undefined ? null : await copiedSampleAt(journal, wanted)
        const isAbout = async ({id, settled = []}: Change, name: LibraryPath): Promise<boolean> =>
            settled.some(conflict => isConflictUnder(conflict, name))
            || (await journal.deltas(id)).some(delta => isDeltaUnder(delta, name) || lastSeen(delta).id === copied)
        const found: Change[] = []
        for (const change of await journal.changes()) {
            if (wanted !== undefined && change.kind === 'merge') {
                continue
            }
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
            if (wanted === undefined || await isAbout(change, wanted)) {
                found.push(change)
            }
        }
        return found
    }

    return {
        folder, status, log,
        apply: plan => recording(plan.meta.summary, onRecorded => applyLocked(plan, onRecorded)),
        mergeFrom: (from, sender) => recording('merging', onRecorded => mergeLocked(from, sender, onRecorded)),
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
