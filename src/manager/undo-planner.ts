import {isDeltaUnder} from "@/manager/deltas"
import {ManagerError} from "@/manager/errors"
import {Occupancy} from "@/manager/occupancy"
import {toLibraryPath} from "@/manager/paths"
import {assemblePlan, canGoTo, DraftPlan, OperationOf, PlanInput, samples} from "@/manager/planner"
import {Change, ChangeId, LibraryPath, RecordDelta, SampleDelta, SampleId, SampleRecord, Skip} from "@/manager/types"
import {requireNoEdits, requireReadable, UnrecordedFiles} from "@/manager/unrecorded"

/** A sample with one change reversed, as far as it can be. */
interface Reversal {
    readonly current: SampleRecord
    readonly wanted: SampleRecord
    readonly changedSince: boolean
}

function sameContent(a: SampleRecord, b: SampleRecord): boolean {
    return a.content.hash === b.content.hash && a.content.size === b.content.size
}

function isSame(a: SampleRecord, b: SampleRecord): boolean {
    return a.path === b.path && a.deleted === b.deleted && sameContent(a, b)
}

/** Takes back each field the change set, unless the field has changed again since. An addition is deleted. */
function reverse(current: SampleRecord, {before, after}: SampleDelta): Reversal {
    if (before === null) {
        const untouched = isSame(current, after)
        return {current, wanted: untouched ? {...current, deleted: true} : current, changedSince: !untouched}
    }
    let wanted = current
    let changedSince = false
    if (before.path !== after.path) {
        if (current.path === after.path) {
            wanted = {...wanted, path: before.path}
        } else {
            changedSince = true
        }
    }
    if (!sameContent(before, after)) {
        if (sameContent(current, after)) {
            wanted = {...wanted, content: before.content}
        } else {
            changedSince = true
        }
    }
    if (before.deleted !== after.deleted) {
        if (current.deleted === after.deleted) {
            wanted = {...wanted, deleted: before.deleted}
        } else {
            changedSince = true
        }
    }
    return {current, wanted, changedSince}
}

/**
 * The samples that cannot be given their new place. First those that would clash with a file that stays where
 * it is, recorded or not, which can make others stay too; then those that would clash only with each other.
 * A sample that stays no longer takes its edited files along, so they are then in the way of others.
 */
function blocked(records: ReadonlyMap<SampleId, SampleRecord>,
    reversals: ReadonlyMap<SampleId, Reversal>, unrecorded: UnrecordedFiles): ReadonlySet<SampleId> {
    /** Samples that would take up a place they do not have now. */
    const movers = new Map<string, Reversal>()
    for (const [id, reversal] of reversals) {
        const {current, wanted} = reversal
        if (!wanted.deleted && (current.deleted || current.path !== wanted.path)) {
            movers.set(id, reversal)
        }
    }
    const result = new Occupancy()
    for (const record of records.values()) {
        const final = reversals.get(record.id)?.wanted ?? record
        if (!final.deleted) {
            result.add(final.id, final.path)
        }
    }

    const stopped = new Set<SampleId>()
    const queue: string[] = []
    const queueClashing = (path: LibraryPath, self?: string) => {
        for (const other of result.others(path, self)) {
            if (movers.has(other)) {
                queue.push(other)
            }
        }
    }
    const stop = (id: string) => {
        const mover = movers.get(id)
        if (!mover) {
            return
        }
        movers.delete(id)
        stopped.add(id)
        result.remove(id, mover.wanted.path)
        if (!mover.current.deleted) {
            result.add(id, mover.current.path)
            queueClashing(mover.current.path, id)
        }
        unrecorded.editsOf(id).forEach(path => queueClashing(path))
    }
    const drain = () => {
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
            stop(id)
        }
    }

    const isMoving = (id: SampleId) => movers.has(id)
    const isInTheWay = (path: LibraryPath, self: SampleId) => {
        for (const other of result.others(path, self)) {
            if (!movers.has(other)) {
                return true
            }
        }
        return unrecorded.blocks(path, isMoving)
    }
    for (const [id, {wanted}] of movers) {
        if (isInTheWay(wanted.path, id)) {
            queue.push(id)
        }
    }
    drain()
    const together = [...movers].filter(([id, {wanted}]) => !canGoTo(wanted.path, id, result))
    together.forEach(([id]) => stop(id))
    drain()
    return stopped
}

interface Reversing {
    readonly kind: 'undo' | 'redo'
    /** The change being reversed, and its deltas. */
    readonly target: ChangeId
    readonly deltas: readonly RecordDelta[]
}

function planReversal(op: OperationOf<'undo'> | OperationOf<'redo'>, input: PlanInput, reversing: Reversing): DraftPlan {
    const {kind, target, deltas} = reversing
    const folder = op.path === undefined ? undefined : toLibraryPath(op.path)
    const selected = folder === undefined ? deltas : deltas.filter(delta => isDeltaUnder(delta, folder))
    if (folder !== undefined && selected.length === 0) {
        throw new ManagerError('NOT_FOUND',
            `Change ${target} has no sample at ${JSON.stringify(folder)}`, [folder])
    }

    const reversals = new Map<SampleId, Reversal>()
    for (const delta of selected) {
        if (delta.after === null) {
            // A dropped copy was never a sample of its own, so there is nothing to take back.
            continue
        }
        const current = input.records.get(delta.after.id)
        if (!current) {
            throw new ManagerError('BAD_RECORD',
                `Change ${target} names a sample that has no record: ${delta.after.id}`, [delta.after.id])
        }
        reversals.set(current.id, reverse(current, delta))
    }

    requireNoEdits(input.scan, new Set([...reversals.values()]
        .filter(({current, wanted}) => !current.deleted && wanted.deleted).map(({current}) => current.id)))
    requireReadable(input.scan, new Set([...reversals.values()]
        .filter(({current, wanted}) => !current.deleted && !sameContent(current, wanted)).map(({current}) => current.id)))
    const unrecorded = new UnrecordedFiles(input.scan, input.skipped)
    const stopped = blocked(input.records, reversals, unrecorded)
    const changes: SampleDelta[] = []
    const skipped: Skip[] = []
    for (const [id, {current, wanted, changedSince}] of reversals) {
        if (stopped.has(id)) {
            skipped.push({path: current.path, reason: unrecorded.hiddenBy(wanted.path) ? 'unreadable' : 'path-taken'})
            continue
        }
        if (changedSince) {
            skipped.push({path: current.path, reason: 'changed-since'})
        }
        if (!isSame(current, wanted)) {
            changes.push({before: current, after: wanted})
        }
    }
    if (changes.length + skipped.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', `There is nothing left to ${kind} in change ${target}`, [target])
    }

    const verb = kind === 'undo' ? 'Undo' : 'Redo'
    const under = folder === undefined ? '' : ` under ${folder}`
    const summary = `${verb} ${target.slice(0, 7)}${under} (${samples(changes.length)})`
    return assemblePlan(op, input, {kind, summary, deltas: changes, skipped, target, path: folder})
}

/** Reverses a change, given what it did. Later changes to other fields and samples stay. */
export function planUndo(op: OperationOf<'undo'>, input: PlanInput, deltas: readonly RecordDelta[]): DraftPlan {
    return planReversal(op, input, {kind: 'undo', target: op.change, deltas})
}

/** Reapplies an undone change, by undoing the undo. */
export function planRedo(op: OperationOf<'redo'>, input: PlanInput,
    undo: {change: Change; deltas: readonly RecordDelta[]}): DraftPlan {
    return planReversal(op, input, {kind: 'redo', target: undo.change.id, deltas: undo.deltas})
}
