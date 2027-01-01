import path from "node:path"
import {resolveUnder} from "@/manager/conflicts"
import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {FolderMove} from "@/manager/holding/follow"
import {Part} from "@/manager/holding/part"
import {Occupancy} from "@/manager/occupancy"
import {ConflictEntry} from "@/manager/merge/types"
import {findClashes, isUnder, pathKey, rebase, toLibraryPath} from "@/manager/paths"
import {NO_METADATA, requireOwnName, SkippedNames, skippedToo} from "@/manager/skipped-files"
import {
    ChangeId, ChangeMeta, Comparison, Conflict, Ingest, LibraryPath, Operation, Plan, SampleDelta, SampleId, SampleRecord, Skip,
    SkippedMetadata, SourceFile,
} from "@/manager/types"
import {cannotRead} from "@/manager/unreadable"
import {requireNoEdits, UnrecordedFiles} from "@/manager/unrecorded"

export interface PlanInput {
    readonly head: ChangeId
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    readonly machine: string
    /** What belongs on this machine. */
    readonly part: Part
    readonly scan: FolderScan
    /** What other programs left in the sample folder. */
    readonly skipped: SkippedNames
    readonly newId: () => SampleId
}

/** What a planner knows of a file to take in; how it looks, and what it is for this machine, is added when the plan is finished. */
export type DraftIngest = Omit<Ingest, 'seen'>
export interface DraftPlan extends Omit<Plan, 'ingests' | 'here' | 'toFetch'> {
    readonly ingests: readonly DraftIngest[]
}

export type OperationOf<K extends Operation['kind']> = Extract<Operation, {kind: K}>

/** What a plan is made of, beyond what every plan has. */
export interface PlanParts {
    readonly kind: ChangeMeta['kind']
    readonly summary: string
    readonly deltas?: readonly SampleDelta[]
    readonly ingests?: readonly DraftIngest[]
    readonly skipped?: readonly Skip[]
    readonly metadata?: SkippedMetadata
    readonly target?: ChangeId
    readonly path?: LibraryPath
    readonly moved?: FolderMove
    readonly settles?: readonly Conflict[]
    readonly uncertain?: readonly LibraryPath[]
    readonly comparison?: Comparison
    readonly sources?: readonly SourceFile[]
    /** How many samples it is about, if neither the deltas nor the ingests tell. */
    readonly altered?: number
}

const CONFIRM_ABOVE = 100

export function samples(count: number): string {
    return `${count} ${count === 1 ? 'sample' : 'samples'}`
}

export function conflictCount(count: number): string {
    return `${count} ${count === 1 ? 'conflict' : 'conflicts'}`
}

export function assemblePlan(operation: Operation, input: PlanInput, parts: PlanParts): DraftPlan {
    const {
        kind, summary, deltas = [], ingests = [], skipped = [], target, path: folder, moved, settles = [], uncertain = [],
        comparison = null, sources = [], metadata = NO_METADATA, altered = deltas.length + ingests.length,
    } = parts
    const meta: ChangeMeta = {
        version: 1, kind, machine: input.machine, summary,
        ...(target === undefined ? {} : {target}),
        ...(folder === undefined ? {} : {path: folder}),
        ...(settles.length === 0 ? {} : {settled: settles}),
        ...(moved === undefined ? {} : {moved}),
    }
    return {
        operation, expectedHead: input.head, meta, deltas, ingests, skipped, settles, uncertain, comparison, sources, ...metadata,
        // Settling cannot be undone, so it asks much sooner. A guess can give every machine the wrong audio.
        needsConfirmation: altered > CONFIRM_ABOVE || settles.length > 1 || uncertain.length > 0,
    }
}

function liveUnder(input: PlanInput, folder: LibraryPath): SampleRecord[] {
    const found = [...input.records.values()].filter(record => !record.deleted && isUnder(record.path, folder))
    if (found.length === 0) {
        throw new ManagerError('NOT_FOUND', `No sample at ${JSON.stringify(folder)}`, [folder])
    }
    return found
}

type Position = Pick<SampleRecord, 'id' | 'path' | 'deleted'>

export function occupancyOf(records: Iterable<Position>): Occupancy {
    const occupancy = new Occupancy()
    for (const record of records) {
        if (!record.deleted) {
            occupancy.add(record.id, record.path)
        }
    }
    return occupancy
}

/** Whether a sample can be at a path as far as the others in the library go. Where it is now is not in its way. */
export function canGoTo(path: LibraryPath, id: SampleId, occupancy: Occupancy): boolean {
    return occupancy.isFree(path, id)
}

export function pathTaken(taken: readonly LibraryPath[]): ManagerError {
    return new ManagerError('PATH_TAKEN', `Already in use: ${taken.map(p => JSON.stringify(p)).join(', ')}`, taken)
}

/** Refuses a result that no folder can hold, wherever the plan came from. */
export function requireNoClashes(records: ReadonlyMap<SampleId, SampleRecord>, {deltas, ingests}: Plan): void {
    const result = new Map<SampleId, SampleRecord>(records)
    deltas.forEach(({after}) => result.set(after.id, after))
    // Only the paths count here.
    ingests.forEach(({record}) => result.set(record.id, {...record, content: {hash: '', size: 0}}))
    const clashes = findClashes(result.values())
    if (clashes.length > 0) {
        throw pathTaken([...new Set(clashes.flat())])
    }
}

/**
 * Refuses a result in which a changed or new file clashes with another, looking only at how it all ends up,
 * or with an unrecorded file. The changed samples are the ones moving, so their own edits are not in the way.
 */
function requireRoom(input: PlanInput, changed: readonly Position[]): void {
    const result = new Map<SampleId, Position>(input.records)
    changed.forEach(record => result.set(record.id, record))
    const occupancy = occupancyOf(result.values())
    const unrecorded = new UnrecordedFiles(input.scan, input.skipped)
    const moving = new Set(changed.map(r => r.id))
    const isBlocked = ({path: at}: Position): boolean => unrecorded.blocks(at, id => moving.has(id))
    const hidden = changed.filter(r => !r.deleted && isBlocked(r)).flatMap(r => unrecorded.hiddenBy(r.path) ?? [])
    if (hidden.length > 0) {
        throw cannotRead([...new Set(hidden)])
    }
    const taken = changed.filter(r => !r.deleted
        && (!canGoTo(r.path, r.id, occupancy) || isBlocked(r))).map(r => r.path)
    if (taken.length > 0) {
        throw pathTaken([...new Set(taken)])
    }
}

export function planMove(op: OperationOf<'move'>, input: PlanInput): DraftPlan {
    const from = toLibraryPath(op.from)
    const to = toLibraryPath(op.to)
    const found = liveUnder(input, from)
    if (isUnder(to, from) && pathKey(to) !== pathKey(from)) {
        throw new ManagerError('BAD_PATH', `${JSON.stringify(from)} cannot be moved into itself`, [from, to])
    }
    requireOwnName(to, found.length === 1 && pathKey(found[0].path) === pathKey(from), from)
    const deltas = found.map(before => ({before, after: {...before, path: rebase(before.path, from, to)}}))
        .filter(({before, after}) => before.path !== after.path)
    if (deltas.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', `Everything is at ${JSON.stringify(to)} already`, [to])
    }
    requireRoom(input, deltas.map(d => d.after))
    return assemblePlan(op, input,
        {kind: 'move', deltas, moved: {from, to}, summary: `Move ${from} to ${to} (${samples(deltas.length)})`})
}

export function planDelete(op: OperationOf<'delete'>, input: PlanInput): DraftPlan {
    const folder = toLibraryPath(op.path)
    const found = liveUnder(input, folder)
    requireNoEdits(input.scan, new Set(found.map(record => record.id)))
    const deltas = found.map(before => ({before, after: {...before, deleted: true}}))
    return assemblePlan(op, input, {kind: 'delete', deltas, summary: `Delete ${folder} (${samples(deltas.length)})`})
}

function isInside(file: string, folder: string): boolean {
    const relative = path.relative(folder.normalize('NFC'), file.normalize('NFC'))
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export function planAdd(op: OperationOf<'add'>, input: PlanInput, folder: string,
    files: readonly {source: string; relative: string}[], metadata = NO_METADATA): DraftPlan {
    const into = op.into === '' ? '' : toLibraryPath(op.into)
    requireOwnName(into, false)
    const inside = files.filter(({source}) => isInside(source, folder)).map(f => f.source)
    if (inside.length > 0) {
        throw new ManagerError('BAD_PATH',
            `Already inside the library folder; use record instead: ${inside.map(p => JSON.stringify(p)).join(', ')}`,
            inside)
    }
    if (files.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', `There are no files to add${skippedToo(metadata)}`, op.sources)
    }
    const ingests = files.map(({source, relative}) => ({
        source,
        record: {id: input.newId(), path: toLibraryPath(into === '' ? relative : `${into}/${relative}`), deleted: false},
    }))
    requireRoom(input, ingests.map(i => i.record))
    const where = into === '' ? '' : ` into ${into}`
    return assemblePlan(op, input, {kind: 'add', ingests, metadata, summary: `Add ${samples(ingests.length)}${where}`})
}

/** Accepts what is shown at or below the path. It alters no record, so only its `settles` tells what it does. */
export function planResolve(op: OperationOf<'resolve'>, input: PlanInput,
    conflicts: ReadonlyMap<SampleId, ConflictEntry>): DraftPlan {
    const folder = op.path === '' ? undefined : toLibraryPath(op.path)
    const {settles} = resolveUnder({records: input.records, conflicts}, folder ?? '')
    if (settles.length === 0) {
        if (folder === undefined) {
            throw new ManagerError('NOTHING_TO_DO', 'There are no conflicts in the library')
        }
        liveUnder(input, folder)
        throw new ManagerError('NOTHING_TO_DO', `There is no conflict at ${JSON.stringify(folder)}`, [folder])
    }
    const where = folder === undefined ? '' : ` at ${folder}`
    return assemblePlan(op, input,
        {kind: 'resolve', settles, path: folder, summary: `Settle ${conflictCount(settles.length)}${where}`})
}
