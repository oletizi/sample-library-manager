import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {Occupancy} from "@/manager/occupancy"
import {cutToBytes, NAME_BYTES, nameBytes, pathKey, toLibraryPath} from "@/manager/paths"
import {assemblePlan, DraftIngest, DraftPlan, occupancyOf, OperationOf, pathTaken, PlanInput, samples} from "@/manager/planner"
import {LibraryPath, SampleId, SampleRecord, Skip} from "@/manager/types"
import {cannotRead, hiddenBy} from "@/manager/unreadable"
import {UnrecordedFiles} from "@/manager/unrecorded"

type Edit = FolderScan['edited'][number]

/** The files a `record` is about. */
interface Selected {
    readonly edited: readonly Edit[]
    readonly unknown: readonly LibraryPath[]
    readonly skipped: Skip[]
    /** Whether the owner named exactly this file. */
    readonly isNamed: (file: LibraryPath) => boolean
}

/** Refuses an unsupported file named exactly; checked first, since its name may not be a library path. */
function refuseUnsupported(names: readonly string[], input: PlanInput): void {
    const keys = new Set(names.map(pathKey))
    const refused = input.scan.unsupported.filter(name => keys.has(pathKey(name)))
    if (refused.length > 0) {
        throw new ManagerError('UNSUPPORTED_FILE',
            `Cannot be recorded: ${refused.map(p => JSON.stringify(p)).join(', ')}`, refused)
    }
}

/** Refuses a name that cannot be read, or is in a folder that cannot. */
function refuseUnreadable(names: readonly LibraryPath[], {scan: {unreadable}}: PlanInput): void {
    const find = hiddenBy(unreadable)
    const found = new Set(names.flatMap(name => find(name) ?? []))
    if (found.size > 0) {
        throw cannotRead([...found])
    }
}

/**
 * Refuses a name that matches nothing in the folder or the library. Returns a test for whether a file is
 * named, or lies in a named folder; without names, all are.
 */
function matcher(paths: readonly LibraryPath[] | undefined, input: PlanInput): (file: LibraryPath) => boolean {
    if (paths === undefined) {
        return () => true
    }
    const named = new Map(paths.map(name => [pathKey(toLibraryPath(name)), name]))
    const unmatched = new Set(named.keys())
    const namesOf = (p: LibraryPath): string[] => {
        const parts = pathKey(p).split('/')
        return parts.map((_, i) => parts.slice(0, i + 1).join('/')).filter(key => named.has(key))
    }
    const {edited, unknown, missing, unsupported, unreadable, unjudged} = input.scan
    const live = [...input.records.values()].filter(r => !r.deleted).map(r => r.path)
    const hidden = [...unreadable, ...unjudged].map(each => each.path)
    for (const list of [edited.map(e => e.path), hidden, unknown, missing, unsupported, live]) {
        list.forEach(p => namesOf(p).forEach(key => unmatched.delete(key)))
    }
    if (unmatched.size > 0) {
        const lost = [...named].filter(([key]) => unmatched.has(key)).map(([, name]) => name)
        throw new ManagerError('NOT_FOUND', `Nothing at ${lost.map(p => JSON.stringify(p)).join(', ')}`, lost)
    }
    return file => namesOf(file).length > 0
}

/** The sample whose version an edit was made from, if it still has that version. */
function currentFor({base}: Edit, input: PlanInput): SampleRecord | undefined {
    const record = input.records.get(base.id)
    return record && !record.deleted && record.content.hash === base.hash ? record : undefined
}

/**
 * Edits that cannot be judged yet: those of files still changing, and those that would take the place of a
 * sample whose own file is still changing.
 */
function waiting(input: PlanInput, settling: ReadonlySet<LibraryPath>): (edit: Edit) => boolean {
    const unsettled = new Set<SampleId>()
    for (const {path, base} of input.scan.edited) {
        const record = input.records.get(base.id)
        if (settling.has(path) && record && pathKey(path) === pathKey(record.path)) {
            unsettled.add(base.id)
        }
    }
    return edit => settling.has(edit.path) || (unsettled.has(edit.base.id) && currentFor(edit, input) !== undefined)
}

function select(op: OperationOf<'record'>, input: PlanInput, settling: ReadonlySet<LibraryPath>): Selected {
    refuseUnsupported(op.paths ?? [], input)
    refuseUnreadable(op.paths ?? [], input)
    const isSelected = matcher(op.paths, input)
    const exactly = new Set((op.paths ?? []).map(pathKey))
    const skipped: Skip[] = []
    const isWaiting = waiting(input, settling)
    const skip = (path: LibraryPath) => skipped.push({path, reason: 'still-changing'})

    const edited: Edit[] = []
    for (const edit of input.scan.edited.filter(e => isSelected(e.path))) {
        if (isWaiting(edit)) {
            skip(edit.path)
        } else {
            edited.push(edit)
        }
    }
    const unknown: LibraryPath[] = []
    for (const file of input.scan.unknown.filter(isSelected)) {
        if (settling.has(file)) {
            skip(file)
        } else {
            unknown.push(file)
        }
    }
    input.scan.unreadable.filter(each => isSelected(each.path))
        .forEach(({path}) => skipped.push({path, reason: 'unreadable'}))
    return {edited, unknown, skipped, isNamed: file => exactly.has(pathKey(file))}
}

/** Edits that continue their sample: made from the version it has, one per sample, best the file at its path. */
function continuations(edited: readonly Edit[], input: PlanInput): ReadonlyMap<LibraryPath, SampleRecord> {
    const chosen = new Map<SampleId, {file: LibraryPath; record: SampleRecord}>()
    for (const edit of edited) {
        const record = currentFor(edit, input)
        if (record && (!chosen.has(record.id) || pathKey(edit.path) === pathKey(record.path))) {
            chosen.set(record.id, {file: edit.path, record})
        }
    }
    return new Map([...chosen.values()].map(({file, record}) => [file, record]))
}

/** The words that a copy gets, with any number that there can be. */
const COPY_BYTES = nameBytes(' (edited copy 1000000000)')
/** Longer ones are not extensions but part of the name. */
const EXTENSION_BYTES = 32
const COPY = /^ \(edited copy(?: ([1-9][0-9]*))?\)$/

/** The parts of a path around the words for a copy. The name is cut where there would be no room for those. */
function aroundCopy(wanted: LibraryPath): readonly [stem: string, extension: string] {
    const start = wanted.lastIndexOf('/') + 1
    const dot = wanted.lastIndexOf('.')
    const end = dot > start ? dot : wanted.length
    if (nameBytes(wanted.slice(start)) + COPY_BYTES <= NAME_BYTES) {
        return [wanted.slice(0, end), wanted.slice(end)]
    }
    const extension = nameBytes(wanted.slice(end)) > EXTENSION_BYTES ? '' : wanted.slice(end)
    const name = wanted.slice(start, wanted.length - extension.length)
    return [wanted.slice(0, start) + cutToBytes(name, NAME_BYTES - COPY_BYTES - nameBytes(extension)), extension]
}

/** Gives out names for copies of edited files, beside the given path. */
class CopyNames {
    /** Per wanted path, the number to try next: the ones before it are in use, and stay so. */
    private readonly next = new Map<string, number>()

    constructor(private readonly library: Occupancy, private readonly disk: UnrecordedFiles,
        private readonly inUse: number) {
    }

    /** Null if no name in that folder can be had. `file` is the edited file, which is not in its own way. */
    find(wanted: LibraryPath, file: LibraryPath): LibraryPath | null {
        if (this.library.isBelowFile(wanted) || this.disk.isBelowFile(wanted, file)) {
            return null
        }
        const [stem, extension] = aroundCopy(wanted)
        const isFree = (name: LibraryPath) => this.library.isFree(name) && this.disk.isFree(name, file)

        // The file may already be where a copy belongs, below the numbers still to be tried.
        const key = pathKey(file)
        const [head, tail] = [pathKey(stem), pathKey(extension)]
        const isShaped = key.startsWith(head) && key.endsWith(tail) && key.length > head.length + tail.length
        const own = isShaped ? COPY.exec(key.slice(head.length, key.length - tail.length)) : null
        if (own) {
            const name = `${stem}${own[0]}${extension}`
            if (isFree(name)) {
                return name
            }
        }
        const wantedKey = pathKey(wanted)
        // Each path in use takes at most one number, so one of these is free.
        for (let n = this.next.get(wantedKey) ?? 1; n <= this.inUse + 1; n++) {
            const suffix = n === 1 ? ' (edited copy)' : ` (edited copy ${n})`
            const name = `${stem}${suffix}${extension}`
            if (isFree(name)) {
                this.next.set(wantedKey, n + 1)
                return name
            }
        }
        return null
    }
}

/** The plan's new and changed samples, as they are found. */
class Recording {
    readonly ingests: DraftIngest[] = []
    readonly refused: LibraryPath[] = []
    /** Named new files that are where the library has a sample. */
    readonly ofOthers: LibraryPath[] = []
    /** The files taken in that only their place connects with a sample. */
    readonly uncertain: LibraryPath[] = []
    /** Paths of the library as it will be. */
    private readonly library: Occupancy
    private readonly disk: UnrecordedFiles
    private readonly copies: CopyNames

    constructor(private readonly input: PlanInput, private readonly selected: Selected,
        private readonly sourceOf: (path: LibraryPath) => string) {
        this.library = occupancyOf(input.records.values())
        this.disk = new UnrecordedFiles(input.scan)
        this.copies = new CopyNames(this.library, this.disk, input.records.size + 2 * this.disk.count)
    }

    continue(edit: Edit, record: SampleRecord): void {
        this.note(edit)
        this.ingest(edit.path, record.id, record.path)
    }

    addUnknown(file: LibraryPath): void {
        if (this.library.isFree(file)) {
            this.create(file, file)
        } else {
            this.sampleThere(file)
        }
    }

    /** An edit that does not continue its sample becomes a new one, beside it or where the file is. */
    branch(edit: Edit): void {
        const {path: file, base} = edit
        const record = this.input.records.get(base.id)
        const live = record && !record.deleted ? record : undefined
        if (!live && this.library.isFree(file) && this.disk.isFree(file, file)) {
            this.note(edit)
            this.create(file, file)
            return
        }
        const name = this.copies.find(live?.path ?? file, file)
        if (name === null) {
            this.taken(file, live?.path ?? file)
        } else {
            this.note(edit)
            this.create(file, name)
        }
    }

    private note({path: file, base}: Edit): void {
        if (base.uncertain) {
            this.uncertain.push(file)
        }
    }

    /** The library has a sample where this new file is, and the owner has to choose another name. */
    private sampleThere(file: LibraryPath): void {
        if (this.selected.isNamed(file)) {
            this.ofOthers.push(file)
        } else {
            this.selected.skipped.push({path: file, reason: 'sample-there'})
        }
    }

    /** There is no room for the file at `wanted`, or beside it. */
    private taken(file: LibraryPath, wanted: LibraryPath): void {
        if (this.selected.isNamed(file)) {
            this.refused.push(file)
        } else {
            this.selected.skipped.push({path: file, reason: this.disk.hiddenBy(wanted) ? 'unreadable' : 'path-taken'})
        }
    }

    private create(file: LibraryPath, at: LibraryPath): void {
        const id = this.input.newId()
        this.library.add(id, at)
        this.ingest(file, id, at)
    }

    private ingest(file: LibraryPath, id: SampleId, at: LibraryPath): void {
        this.ingests.push({source: this.sourceOf(file), record: {id, path: at, deleted: false}})
    }
}

export function planRecord(op: OperationOf<'record'>, input: PlanInput, sourceOf: (path: LibraryPath) => string,
    settling: ReadonlySet<LibraryPath>): DraftPlan {
    const selected = select(op, input, settling)
    const {edited, unknown, skipped} = selected
    const recording = new Recording(input, selected, sourceOf)

    const continued = continuations(edited, input)
    for (const edit of edited) {
        const record = continued.get(edit.path)
        if (record) {
            recording.continue(edit, record)
        }
    }
    const beforeNewFiles = recording.ingests.length
    unknown.forEach(file => recording.addUnknown(file))
    const newFiles = recording.ingests.length - beforeNewFiles
    edited.filter(e => !continued.has(e.path)).forEach(edit => recording.branch(edit))

    const {ingests, refused, ofOthers, uncertain} = recording
    if (ofOthers.length > 0) {
        throw new ManagerError('PATH_TAKEN', `The library has a sample of its own at ${ofOthers.map(p => JSON.stringify(p)).join(', ')}. `
            + 'Give your file another name and record it under that; then the sample is put in its place', ofOthers)
    }
    if (refused.length > 0) {
        throw pathTaken(refused)
    }
    if (ingests.length + skipped.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', 'There is nothing to record', op.paths)
    }
    const kind = ingests.length > newFiles ? 'edit' : 'add'
    return assemblePlan(op, input, {kind, ingests, skipped, uncertain, summary: `Record ${samples(ingests.length)}`})
}
