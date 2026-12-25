import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {Occupancy} from "@/manager/occupancy"
import {isUnder, pathKey, rebase, toLibraryPath} from "@/manager/paths"
import {
    ChangeId, ChangeMeta, Ingest, LibraryPath, Operation, Plan, RecordDelta, SampleId, SampleRecord, Skip,
} from "@/manager/types"

export interface PlanInput {
    readonly head: ChangeId
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    readonly machine: string
    readonly scan: FolderScan
    readonly newId: () => SampleId
}

export type OperationOf<K extends Operation['kind']> = Extract<Operation, {kind: K}>

/** What a plan is made of, beyond what every plan has. */
export interface PlanParts {
    readonly kind: ChangeMeta['kind']
    readonly summary: string
    readonly deltas?: readonly RecordDelta[]
    readonly ingests?: readonly Ingest[]
    readonly skipped?: readonly Skip[]
    readonly target?: ChangeId
    readonly path?: LibraryPath
}

const CONFIRM_ABOVE = 100

export function samples(count: number): string {
    return `${count} ${count === 1 ? 'sample' : 'samples'}`
}

export function assemblePlan(operation: Operation, input: PlanInput, parts: PlanParts): Plan {
    const {kind, summary, deltas = [], ingests = [], skipped = [], target, path: folder} = parts
    const meta: ChangeMeta = {
        version: 1, kind, machine: input.machine, summary,
        ...(target === undefined ? {} : {target}),
        ...(folder === undefined ? {} : {path: folder}),
    }
    return {
        operation, expectedHead: input.head, meta, deltas, ingests, skipped,
        needsConfirmation: deltas.length + ingests.length > CONFIRM_ABOVE,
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

function occupancyOf(records: Iterable<Position>): Occupancy {
    const occupancy = new Occupancy()
    for (const record of records) {
        if (!record.deleted) {
            occupancy.add(record.id, record.path)
        }
    }
    return occupancy
}

function pathTaken(taken: readonly LibraryPath[]): ManagerError {
    return new ManagerError('PATH_TAKEN', `Already in use: ${taken.map(p => JSON.stringify(p)).join(', ')}`, taken)
}

/** Refuses a result in which a changed or new file clashes with another, looking only at how it all ends up. */
function requireRoom(input: PlanInput, changed: readonly Position[]): void {
    const result = new Map<SampleId, Position>(input.records)
    changed.forEach(record => result.set(record.id, record))
    const occupancy = occupancyOf(result.values())
    const taken = changed.filter(r => !r.deleted && !occupancy.isFree(r.path, r.id)).map(r => r.path)
    if (taken.length > 0) {
        throw pathTaken([...new Set(taken)])
    }
}

export function planMove(op: OperationOf<'move'>, input: PlanInput): Plan {
    const from = toLibraryPath(op.from)
    const to = toLibraryPath(op.to)
    const found = liveUnder(input, from)
    if (from === to) {
        throw new ManagerError('NOTHING_TO_DO', `${JSON.stringify(from)} is there already`, [from])
    }
    if (isUnder(to, from) && pathKey(to) !== pathKey(from)) {
        throw new ManagerError('BAD_PATH', `${JSON.stringify(from)} cannot be moved into itself`, [from, to])
    }
    const deltas = found.map(before => ({before, after: {...before, path: rebase(before.path, from, to)}}))
        .filter(({before, after}) => before.path !== after.path)
    if (deltas.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', `Everything is at ${JSON.stringify(to)} already`, [to])
    }
    requireRoom(input, deltas.map(d => d.after))
    return assemblePlan(op, input, {kind: 'move', deltas, summary: `Move ${from} to ${to} (${samples(deltas.length)})`})
}

export function planDelete(op: OperationOf<'delete'>, input: PlanInput): Plan {
    const folder = toLibraryPath(op.path)
    const found = liveUnder(input, folder)
    const ids = new Set(found.map(record => record.id))
    const edited = input.scan.edited.filter(({base}) => ids.has(base.id)).map(e => e.path)
    if (edited.length > 0) {
        throw new ManagerError('UNRECORDED_EDITS',
            `Record these edits first: ${edited.map(p => JSON.stringify(p)).join(', ')}`, edited)
    }
    const deltas = found.map(before => ({before, after: {...before, deleted: true}}))
    return assemblePlan(op, input, {kind: 'delete', deltas, summary: `Delete ${folder} (${samples(deltas.length)})`})
}

function isInside(file: string, folder: string): boolean {
    const relative = path.relative(folder.normalize('NFC'), file.normalize('NFC'))
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export function planAdd(op: OperationOf<'add'>, input: PlanInput, folder: string,
    files: readonly {source: string; relative: string}[]): Plan {
    const into = op.into === '' ? '' : toLibraryPath(op.into)
    const inside = files.filter(({source}) => isInside(source, folder)).map(f => f.source)
    if (inside.length > 0) {
        throw new ManagerError('BAD_PATH',
            `Already inside the library folder; use record instead: ${inside.map(p => JSON.stringify(p)).join(', ')}`,
            inside)
    }
    if (files.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', 'There are no files to add', op.sources)
    }
    const ingests = files.map(({source, relative}) => ({
        source,
        record: {id: input.newId(), path: toLibraryPath(into === '' ? relative : `${into}/${relative}`), deleted: false},
    }))
    requireRoom(input, ingests.map(i => i.record))
    const where = into === '' ? '' : ` into ${into}`
    return assemblePlan(op, input, {kind: 'add', ingests, summary: `Add ${samples(ingests.length)}${where}`})
}

/** A file of the folder, by its library path. */
interface Candidate {
    readonly path: LibraryPath
}

/**
 * The names given to `record`. Refuses one that matches nothing in the folder or the library. Returns a test
 * for whether a candidate is named, or lies in a named folder; without names, all are.
 */
function selection(paths: readonly LibraryPath[] | undefined, input: PlanInput): (c: Candidate) => boolean {
    if (paths === undefined) {
        return () => true
    }
    const named = new Map(paths.map(name => [pathKey(toLibraryPath(name)), name]))
    const unmatched = new Set(named.keys())
    const namesOf = (p: LibraryPath): string[] => {
        const parts = pathKey(p).split('/')
        return parts.map((_, i) => parts.slice(0, i + 1).join('/')).filter(key => named.has(key))
    }
    const {edited, unknown, missing, unsupported} = input.scan
    const live = [...input.records.values()].filter(r => !r.deleted).map(r => r.path)
    for (const list of [edited.map(e => e.path), unknown, missing, unsupported, live]) {
        list.forEach(p => namesOf(p).forEach(key => unmatched.delete(key)))
    }
    if (unmatched.size > 0) {
        const lost = [...named].filter(([key]) => unmatched.has(key)).map(([, name]) => name)
        throw new ManagerError('NOT_FOUND', `Nothing at ${lost.map(p => JSON.stringify(p)).join(', ')}`, lost)
    }
    return candidate => namesOf(candidate.path).length > 0
}

/** The first free name for a copy of an edited file, beside the given path. */
function copyName(wanted: LibraryPath, isFree: (p: LibraryPath) => boolean): LibraryPath {
    const start = wanted.lastIndexOf('/') + 1
    const dot = wanted.lastIndexOf('.')
    const end = dot > start ? dot : wanted.length
    for (let n = 1; ; n++) {
        const suffix = n === 1 ? ' (edited copy)' : ` (edited copy ${n})`
        const name = `${wanted.slice(0, end)}${suffix}${wanted.slice(end)}`
        if (isFree(name)) {
            return name
        }
    }
}

export function planRecord(op: OperationOf<'record'>, input: PlanInput, sourceOf: (path: LibraryPath) => string,
    settling: ReadonlySet<LibraryPath>): Plan {
    const isSelected = selection(op.paths, input)
    const exactly = new Set((op.paths ?? []).map(name => pathKey(toLibraryPath(name))))
    const refused = input.scan.unsupported.filter(name => exactly.has(pathKey(name)))
    if (refused.length > 0) {
        throw new ManagerError('UNSUPPORTED_FILE',
            `Cannot be recorded: ${refused.map(p => JSON.stringify(p)).join(', ')}`, refused)
    }

    const skipped: Skip[] = []
    const settled = (candidate: Candidate): boolean => {
        if (settling.has(candidate.path)) {
            skipped.push({path: candidate.path, reason: 'still-changing'})
            return false
        }
        return true
    }
    const edited = input.scan.edited.filter(isSelected).filter(settled)
    const unknown = input.scan.unknown.map(p => ({path: p})).filter(isSelected).filter(settled)

    const ingests: Ingest[] = []
    const ingest = (file: LibraryPath, id: SampleId, at: LibraryPath) =>
        ingests.push({source: sourceOf(file), record: {id, path: at, deleted: false}})

    // Edits of the version the sample still has. One file per sample: the one at its path, if edited.
    const current = new Map<SampleId, {file: LibraryPath; record: SampleRecord}>()
    for (const {path: file, base} of edited) {
        const record = input.records.get(base.id)
        if (record && !record.deleted && record.content.hash === base.hash
            && (!current.has(base.id) || pathKey(file) === pathKey(record.path))) {
            current.set(base.id, {file, record})
        }
    }
    const inPlace = new Set<LibraryPath>()
    for (const {file, record} of current.values()) {
        ingest(file, record.id, record.path)
        inPlace.add(file)
    }

    /** Paths of the library as it will be. */
    const library = occupancyOf(input.records.values())
    /** Files the library does not account for, which a made-up name must not fall on. */
    const disk = new Occupancy()
    const unrecorded = [...input.scan.unknown, ...input.scan.unsupported, ...input.scan.edited.map(e => e.path)]
    unrecorded.forEach(name => disk.add(name, name))
    const refusedPaths: LibraryPath[] = []
    const taken = (file: LibraryPath) => {
        if (exactly.has(pathKey(file))) {
            refusedPaths.push(file)
        } else {
            skipped.push({path: file, reason: 'path-taken'})
        }
    }
    const create = (file: LibraryPath, at: LibraryPath) => {
        const id = input.newId()
        library.add(id, at)
        ingest(file, id, at)
    }

    const beforeNewFiles = ingests.length
    for (const {path: file} of unknown) {
        if (library.isFree(file)) {
            create(file, file)
        } else {
            taken(file)
        }
    }
    const newFiles = ingests.length - beforeNewFiles
    for (const {path: file, base} of edited) {
        if (inPlace.has(file)) {
            continue
        }
        const record = input.records.get(base.id)
        const live = record && !record.deleted ? record : undefined
        const wanted = live?.path ?? file
        const isFree = (name: LibraryPath) => library.isFree(name) && disk.isFree(name, file)
        if (!live && isFree(file)) {
            create(file, file)
        } else if (library.isBelowFile(wanted)) {
            taken(file)
        } else {
            create(file, copyName(wanted, isFree))
        }
    }

    if (refusedPaths.length > 0) {
        throw pathTaken(refusedPaths)
    }
    if (ingests.length + skipped.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', 'There is nothing to record', op.paths)
    }
    const kind = ingests.length > newFiles ? 'edit' : 'add'
    return assemblePlan(op, input, {kind, ingests, skipped, summary: `Record ${samples(ingests.length)}`})
}
