import {randomUUID} from "node:crypto"
import path from "node:path"
import {isDeepStrictEqual} from "node:util"
import {CheckReport, checkLibrary} from "@/manager/check"
import {resolveUnder} from "@/manager/conflicts"
import {ManagerError} from "@/manager/errors"
import {FreeBytes, freeBytesOf, sweepStaging} from "@/manager/file-cloner"
import {deviceOf, mapLimited} from "@/manager/files"
import {createLog, LogFilter} from "@/manager/history-log"
import {withEffect} from "@/manager/holding/effect"
import {EVERYTHING, Part, partOf, recordsHere} from "@/manager/holding/part"
import {HeldLibrary, holdingDelta, isHolding, planHolding, requireNoRules} from "@/manager/holding/planner"
import {noUndoOf} from "@/manager/holding/reversal"
import {Rules} from "@/manager/holding/rules"
import {Closing, createImporting} from "@/manager/importing"
import {requireLibrary} from "@/manager/layout"
import {InitOptions, makeLibrary} from "@/manager/library-init"
import {LibraryParts, openParts} from "@/manager/library-parts"
import {LibraryStatus, readStatus} from "@/manager/library-status"
import {withLock} from "@/manager/lock"
import {loadMachine, saveMachine} from "@/manager/machine-file"
import {settleChange} from "@/manager/merge/settle"
import {ShownDelta, ShownSamples} from "@/manager/merge/types"
import {createMerging, MergeResult, receiveFrom} from "@/manager/merging"
import {isUnder, pathKey, toLibraryPath} from "@/manager/paths"
import {
    ApplyResult, ApplyStep, createPendingChanges, Followed, NOTHING_LEFT, recording, Settled, union,
} from "@/manager/pending-changes"
import {findNewFiles, FolderView, requireAllSeen, requireUnchanged, SeenPlan, viewFolder, withSeen} from "@/manager/plan-input"
import {planAdd, planDelete, PlanInput, planMove, planResolve, requireNoClashes, samples} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {checkOnce, createProjector, Projector} from "@/manager/projector"
import {planRecord} from "@/manager/record-planner"
import {NOTHING_RECORDED, RecordedFiles, recordedFrom, writeNote} from "@/manager/recorded-files"
import {restoreRecords} from "@/manager/restore"
import {findUndo} from "@/manager/redo-target"
import {
    Change, ChangeId, ContentHash, LibraryPath, OnImportProgress, Operation, Plan, RecordDelta, SampleDelta, SampleId, SampleRecord, Seen,
} from "@/manager/types"
import {GIT_MS, LOCK_MS, SyncLimits} from "@/manager/sync/limits"
import {createPeerLink} from "@/manager/sync/peer-link"
import {createSyncing, Syncing} from "@/manager/sync/sync"
import {Connected, MachineIdentity, PeerAddress, SyncOptions, SyncReport} from "@/manager/sync/types"
import {planRedo, planUndo} from "@/manager/undo-planner"

export type {LogFilter} from "@/manager/history-log"
export type {MergeResult} from "@/manager/merging"
export type {ApplyResult, ApplyStep, Followed} from "@/manager/pending-changes"

/**
 * A sample library on this machine. Every method first checks that the sample folder and its data are there
 * (FOLDER_UNAVAILABLE, NO_LIBRARY). Only `plan`, `apply`, `mergeFrom`, `mergeReceived` and `finishPending` take the
 * lock and change the library or its folder, and `sync` does so for parts of its work. `setArchive`, `connect` and
 * `disconnect` take the sync lock and change only the machine file or the list of known machines. `check`
 * writes to the library's staging folder and removes that again, and `restore` writes to the folder it is given.
 */
export interface SampleLibrary {
    readonly folder: string
    /**
     * Works out what an operation would do, after finishing any pending change. What that kept or missed is
     * in `status` afterwards, as waiting. For an import it reads all of the older copy and the stored audio of it, which can
     * take hours, and stores nothing. It tells `onProgress` how far it is.
     */
    plan(operation: Operation, onProgress?: OnImportProgress): Promise<Plan>
    /**
     * Carries out a plan, or refuses with STALE_PLAN if the library or a source has changed since. What fails
     * once the change is recorded gives RECORDED_NOT_APPLIED, with its ID; any other error means that nothing was.
     *
     * An import is refused with NEEDS_CONFIRMATION while a choice is open. It also stores audio for which nothing is to be
     * recorded. If that is all it does, it leaves the head and the folder as they are: the next sync or change places it.
     *
     * The plan's `meta` is recorded as it is. A web server must therefore keep plans on its own side and hand out
     * tokens for them, never take a plan back from a browser.
     */
    apply(plan: Plan, onProgress?: OnImportProgress): Promise<ApplyResult>
    /**
     * Takes in what another machine has recorded, given the folder of its journal and its ID, and brings the folder
     * up to date. If the journal is JOURNAL_REFUSED, nothing at all has changed. What fails once the head has moved gives
     * RECORDED_NOT_APPLIED, as with `apply`. No audio is fetched: what the store lacks is in `missing`.
     */
    mergeFrom(journal: string, machine: string): Promise<MergeResult>
    /**
     * Merges, by machine ID, what the journal has received from other machines and the library does not contain yet.
     * Empty if there is nothing; then what is pending stays so. If one fails, the message tells if others were merged
     * before it, and RECORDED_NOT_APPLIED is only about the one that failed. No audio is fetched, as with `mergeFrom`.
     */
    mergeReceived(): Promise<readonly MergeResult[]>
    /**
     * Brings the folder up to date with a recorded change that was interrupted, and puts audio in place that has come
     * into the store since its change was recorded. As with any change, files that the owner removed from the folder come
     * back then. Records nothing itself. Files that still have to be left as they are, are `kept` each time. Null if there
     * are none and nothing was done.
     */
    finishPending(): Promise<Followed | null>
    /** LOCKED if another process keeps changing the library meanwhile. */
    status(): Promise<LibraryStatus>
    /** Which folders this machine holds, by the names that they have now. Empty if it holds everything. */
    holding(): Promise<Rules>
    /** The live samples, sorted by path; with a path, those at or below it. */
    list(path?: LibraryPath): Promise<readonly ListedSample[]>
    /** The live samples whose path contains the text, whatever the letter case. */
    find(text: string): Promise<readonly ListedSample[]>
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
    /** Who this machine is, as it is now. */
    machine(): Promise<MachineIdentity>
    /** Marks this machine as an archive, or takes the mark away. ARCHIVE_HOLDS_ALL if it holds only a part. LOCKED, with nothing changed, while a sync runs. */
    setArchive(archive: boolean): Promise<void>
    /**
     * Exchanges history and audio with other machines, merges, and brings the folder up to date. Trouble with one machine is
     * its `problem` in the report, and the others are synced all the same. It fails only if this machine itself is in trouble:
     * its disk, its journal or a lock. LOCKED if another sync runs. The library's own lock is taken only while merging and
     * writing to the folder, so other commands work meanwhile.
     */
    sync(options?: SyncOptions): Promise<SyncReport>
    /**
     * Asks a machine who it is and remembers it. Another one that was known at just that address is forgotten, which the `note`
     * tells. JOURNAL_REFUSED if it has another library. LOCKED while a sync runs.
     */
    connect(peer: PeerAddress): Promise<Connected>
    /** Forgets a machine, by its name, address or ID. What came from it stays. LOCKED while a sync runs. */
    disconnect(name: string): Promise<void>
}

/** A live sample, and whether it belongs on this machine. */
export interface ListedSample extends SampleRecord {
    readonly held: boolean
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
    /** The command that connects to other machines, one word each: `['ssh']` unless a test says otherwise. */
    readonly ssh: readonly string[]
    /** How long to wait for other machines, and how much to move at once; what is absent is as in `limits.ts`. */
    readonly limits?: SyncLimits
}

export const DEFAULT_SETTLE_MS = 5000

const FILES_AT_ONCE = 8
/** For plans that take no files in. */
const NO_SOURCES: ReadonlyMap<string, Seen> = new Map()

interface Parts extends LibraryParts {
    readonly project: Projector['project']
}

/** The library and its folder as a plan is made for them. */
interface Looked {
    readonly view: FolderView
    readonly input: PlanInput
}

function byPath(a: SampleRecord, b: SampleRecord): number {
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/** Refuses a change that needs audio of these samples. On most machines the audio of older versions was never there, which is no fault. */
function requireAudio(missing: readonly LibraryPath[], damaged: readonly LibraryPath[]): void {
    const of = (names: readonly LibraryPath[]): string => `${samples(names.length)}, such as ${JSON.stringify(names[0])}`
    const reasons = [
        ...missing.length === 0 ? [] : [`This needs audio that is not on this machine, of ${of(missing)}`],
        ...damaged.length === 0 ? [] : [`This needs stored audio that is damaged, of ${of(damaged)}. First have all damage found with: `
            + 'sample-library check'],
    ]
    if (reasons.length > 0) {
        throw new ManagerError('MISSING_CONTENT', `${reasons.join('. ')}. If another machine has it, this fetches it: sample-library sync `
            + '--all-versions. Then type the command again', [...missing, ...damaged])
    }
}

function createLibrary(parts: Parts, deps: LibraryDeps): {library: SampleLibrary; syncing: Syncing} {
    const {layout, machine, journal, store, cloner, project} = parts
    const {folder} = layout
    const {runner, onStep} = deps
    const pending = createPendingChanges({layout, machine: machine.id, journal, store, project, runner, onStep})
    const {settle, finish, noteCurrent, followHead, peekState} = pending
    const {mergeLocked, mergeReceivedLocked} = createMerging({layout, machine: machine.id, journal, pending, runner, onStep})
    const {limits = {}, freeBytes = freeBytesOf, now, ssh} = deps
    const syncing = createSyncing({
        layout, machine: machine.id, journal, pending, merging: {mergeReceivedLocked}, now, gitMs: limits.gitMs ?? GIT_MS, lockMs: limits.lockMs ?? LOCK_MS,
        transfer: {runner, store, layout, sharesBlocks: machine.sharesBlocks, freeBytes, limits: limits.transfer},
        linkTo: peer => createPeerLink(peer, machine.id, {runner, ssh, limits: limits.answers}),
    })
    const importing = createImporting({
        layout, journal, store, runner, sharesBlocks: machine.sharesBlocks, freeBytes, stillToPlace: syncing.stillToPlace,
        limits: limits.transfer,
    })
    const log = createLog(journal)

    async function findChange(id: ChangeId): Promise<Change> {
        const change = (await journal.changes()).find(other => other.id === id)
        if (!change) {
            throw new ManagerError('NOT_FOUND', `There is no change ${JSON.stringify(id)}`, [id])
        }
        return change
    }

    async function lookAt({head, state}: Pick<Settled, 'head' | 'state'>): Promise<Looked> {
        const records = await journal.records(head)
        const part = await partOf(journal, machine.id, head, records)
        const view = await viewFolder(folder, await noteCurrent(state, records), recordsHere(part, records), deps.now(), deps.settleMs)
        return {view, input: {head, records, machine: machine.id, part, scan: view.scan, skipped: view.skipped, newId: randomUUID}}
    }

    const heldLibrary = async (records: HeldLibrary['records'], part: Part): Promise<HeldLibrary> =>
        ({records, part, isArchive: (await loadMachine(layout.machine)).archive, folder})

    async function planFor(operation: Operation, settled: Settled, onProgress?: OnImportProgress): Promise<Plan> {
        const looked = await lookAt(settled)
        const {records, part} = looked.input
        return withEffect(await draftFor(operation, looked, onProgress), looked.input, settled.state, await heldLibrary(records, part), journal)
    }

    async function draftFor(operation: Operation, {view, input}: Looked, onProgress?: OnImportProgress): Promise<SeenPlan> {
        const {head, records} = input
        switch (operation.kind) {
            case 'import':
                return importing.plan(operation, input, onProgress)
            case 'move':
                return withSeen(planMove(operation, input), NO_SOURCES)
            case 'delete':
                return withSeen(planDelete(operation, input), NO_SOURCES)
            case 'add': {
                const {files, metadata} = await findNewFiles(operation.sources, layout)
                return withSeen(planAdd(operation, input, folder, files, metadata), new Map(files.map(f => [f.source, f.seen])))
            }
            case 'record': {
                requireAllSeen(operation.paths, view)
                const {scan: {edited, unknown}, fileAt, settling} = view
                const sourceOf = (name: LibraryPath): string => path.join(folder, fileAt(name).name)
                const seen = [...edited.map(edit => edit.path), ...unknown].map(name => [sourceOf(name), fileAt(name)] as const)
                return withSeen(planRecord(operation, input, sourceOf, settling), new Map(seen))
            }
            case 'undo': {
                const undone = await findChange(operation.change)
                const {id, kind} = undone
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
                if (kind === 'hold' || kind === 'release') {
                    throw await noUndoOf(undone, journal, {head, records, machine: machine.id, folder})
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
            case 'hold':
            case 'release':
                return withSeen(planHolding(operation, input, await heldLibrary(records, input.part)), NO_SOURCES)
        }
    }

    /** Refuses a record without sound audio, which is read for that. Gives what was read. */
    async function requireContent(records: ReadonlyMap<SampleId, SampleRecord>,
                                  deltas: readonly SampleDelta[]): Promise<readonly ContentHash[]> {
        const needed = deltas.map(({after}) => after).filter(({id, content, deleted}) => {
            const current = records.get(id)
            return !current || current.content.hash !== content.hash || (current.deleted && !deleted)
        })
        const isSound = checkOnce(store)
        const found = await mapLimited(needed, FILES_AT_ONCE, async ({content}) =>
            !await store.holds(content) ? 'missing' : await isSound(content.hash) ? 'sound' : 'damaged')
        const pathsOf = (what: typeof found[number]): readonly LibraryPath[] =>
            needed.filter((_, index) => found[index] === what).map(record => record.path)
        requireAudio(pathsOf('missing'), pathsOf('damaged'))
        return needed.map(({content}) => content.hash)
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
    function settledFor({operation, meta, settles: planned}: Plan, before: ShownSamples, changed: readonly SampleRecord[]): ShownDelta {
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
    async function applyLocked(plan: Plan, onRecorded: (change: ChangeId) => void, onProgress?: OnImportProgress): Promise<ApplyResult> {
        const {head, state, finished} = await settle()
        if (plan.expectedHead !== head) {
            throw new ManagerError('STALE_PLAN',
                'The library has changed since the plan was made; plan again', [plan.expectedHead])
        }
        const {operation, deltas, ingests, skipped, metadataFiles, unreadableMetadataFolders, meta} = plan
        const metadata = {metadataFiles, unreadableMetadataFolders}
        const earlier = finished ?? NOTHING_LEFT
        const isEmpty = operation.kind !== 'resolve' && !isHolding(operation) && deltas.length + ingests.length === 0
        const nothing = {change: head, affected: 0, skipped, ...metadata, kept: earlier.kept, missing: earlier.missing}
        if (isEmpty && operation.kind !== 'import') {
            return {...nothing, comparison: null, notCompared: null}
        }
        const records = await journal.records(head)
        const part = await partOf(journal, machine.id, head, records)
        requireNoClashes(records, plan)
        const read = await requireContent(records, deltas)
        const imported = operation.kind === 'import' ? await importing.takeIn(operation, plan, part, onProgress) : null
        /** For an import only, and once all is done. */
        const compareAgain = async (at: Pick<Settled, 'head' | 'state'>): Promise<Closing> => operation.kind === 'import' && imported
            ? importing.compareAgain(operation, async () => (await lookAt(at)).input, imported.reading, onProgress)
            : {comparison: null, notCompared: null}
        if (isEmpty) {
            onStep('stored')
            return {...nothing, ...await compareAgain({head, state})}
        }
        // Before anything is stored, and anew, as this machine can have become an archive since.
        const held = isHolding(operation) ? holdingDelta(operation, machine.id, await heldLibrary(records, part)) : null
        const current = await noteCurrent(state, records)
        await sweepStaging(runner, layout.staging)
        const {added, recorded} = imported ? {added: imported.added, recorded: NOTHING_RECORDED} : await takeIn(plan)
        const changed = [...deltas.map(({after}) => after), ...added]
        onStep('stored')
        // Until the folder has followed, this alone tells which of its files the change recorded.
        await writeNote(layout.recorded, head, recorded)
        onStep('noted')

        // Read at the head that the commit expects, so that no conflict is passed over.
        const settled = held?.delta ?? settledFor(plan, {records, conflicts: await journal.conflicts(head)}, changed)
        const change = await journal.commit(head, meta, settled)
        onRecorded(change)
        onStep('committed')

        const result = new Map(records)
        settled.records.forEach(record => result.set(record.id, record))
        const {kept, missing, state: next} = await followHead(change, result, current, recorded,
            new Set([...read, ...added.map(({content}) => content.hash)]))
        return {
            change, affected: held?.affected ?? changed.length, skipped, ...metadata,
            kept: union(earlier.kept, kept), missing: union(earlier.missing, missing),
            ...await compareAgain({head: change, state: next}),
        }
    }

    async function locked<T>(purpose: string, work: () => Promise<T>): Promise<T> {
        await requireLibrary(layout)
        return withLock(layout.lock, purpose, work)
    }

    /** What belongs on this machine as of now. */
    async function partNow(): Promise<{part: Part; records: HeldLibrary['records']}> {
        await requireLibrary(layout)
        const head = await journal.head()
        const records = await journal.records(head)
        return {records, part: await partOf(journal, machine.id, head, records)}
    }

    async function liveSamples(isWanted: (record: SampleRecord) => boolean): Promise<readonly ListedSample[]> {
        const {records, part} = await partNow()
        return EVERYTHING.of(records).filter(isWanted).sort(byPath).map(record => ({...record, held: part.holds(record.path)}))
    }

    async function status(): Promise<LibraryStatus> {
        await requireLibrary(layout)
        return readStatus({layout, machine: machine.id, journal, store}, peekState)
    }

    const library: SampleLibrary = {
        folder, status,
        apply: (plan, onProgress) => recording(onRecorded => locked(plan.meta.summary, () => applyLocked(plan, onRecorded, onProgress))),
        mergeFrom: (from, sender) => recording(onRecorded => locked('merging', async () => {
            // First of all, so that a journal that is refused leaves everything as it was, even what is pending.
            const theirs = await receiveFrom(journal, {kind: 'folder', folder: from}, sender, machine.id)
            onStep('stored')
            return mergeLocked(theirs, sender, onRecorded)
        })),
        mergeReceived: () => locked('merging', mergeReceivedLocked),
        plan: (operation, onProgress) => locked(`planning ${operation.kind}`, async () => planFor(operation, await settle(), onProgress)),
        finishPending: () => locked('finishing a change', finish),
        holding: async () => (await partNow()).part.rules,
        list: async name => {
            const wanted = name === undefined || name === '' ? '' : toLibraryPath(name)
            return liveSamples(record => isUnder(record.path, wanted))
        },
        find: text => liveSamples(record => pathKey(record.path).includes(pathKey(text))),
        log: async filter => {
            await requireLibrary(layout)
            return log(filter)
        },
        show: async id => {
            await requireLibrary(layout)
            const change = await findChange(id)
            return {change, deltas: await journal.deltas(id)}
        },
        restore: async (change, to) => {
            await requireLibrary(layout)
            const records = [...(await journal.records(change)).values()].filter(record => !record.deleted)
            return restoreRecords(records, to, {layout, store, cloner, runner, deviceOf})
        },
        sync: async options => {
            await requireLibrary(layout)
            return syncing.sync(options)
        },
        connect: async peer => {
            await requireLibrary(layout)
            return syncing.connect(peer)
        },
        disconnect: async name => {
            await requireLibrary(layout)
            return syncing.disconnect(name)
        },
        machine: async () => {
            await requireLibrary(layout)
            const {id, name, archive} = await loadMachine(layout.machine)
            return {id, name, archive}
        },
        setArchive: async archive => {
            await requireLibrary(layout)
            // So that no sync goes on with the role that it began with while this changes it.
            await withLock(layout.syncLock, "changing this machine's role", async () => {
                if (archive) {
                    requireNoRules((await partNow()).part.rules, folder)
                }
                await saveMachine(layout.machine, {...await loadMachine(layout.machine), archive})
            })
        },
        check: async () => {
            await requireLibrary(layout)
            return checkLibrary({layout, machine: machine.id, journal, store, runner, sharesBlocks: machine.sharesBlocks,
                freeBytes: deps.freeBytes, readState: peekState})
        },
    }
    return {library, syncing}
}

/** Opens the library of a sample folder. Changes nothing, even if a change is pending. */
export async function openLibrary(folder: string, deps: LibraryDeps): Promise<SampleLibrary> {
    return (await openSyncing(folder, deps)).library
}

/** The same, with the steps of a sync for whoever holds `sync.lock` already. */
export async function openSyncing(folder: string, deps: LibraryDeps): Promise<{library: SampleLibrary; syncing: Syncing}> {
    const {layout, machine, journal, store, cloner} = await openParts(folder, deps.runner, deps.now)
    const {aside, staging} = layout
    const {project} = createProjector({folder: layout.folder, aside, staging, store, cloner})
    return createLibrary({layout, machine, journal, store, cloner, project}, deps)
}

/** Makes a library from an existing folder, which is only read, and opens it. */
export async function initLibrary(folder: string, options: InitOptions, deps: LibraryDeps): Promise<SampleLibrary> {
    const layout = await makeLibrary(folder, options, deps.runner, deps.now, deps.freeBytes)
    return openLibrary(layout.folder, deps)
}
