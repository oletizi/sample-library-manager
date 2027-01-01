import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {Occupancy} from "@/manager/occupancy"
import {CopyNames} from "@/manager/copy-names"
import {pathKey, toLibraryPath} from "@/manager/paths"
import {assemblePlan, DraftIngest, DraftPlan, occupancyOf, OperationOf, pathTaken, PlanInput, samples} from "@/manager/planner"
import {isOnList, metadataOf, nameSkipped, skippedToo} from "@/manager/skipped-files"
import {LibraryPath, SampleId, SampleRecord, Skip, SkippedMetadata} from "@/manager/types"
import {cannotRead, hiddenBy} from "@/manager/unreadable"
import {UnrecordedFiles} from "@/manager/unrecorded"

type Edit = FolderScan['edited'][number]

/** The files a `record` is about. */
interface Selected {
    readonly edited: readonly Edit[]
    readonly unknown: readonly LibraryPath[]
    readonly skipped: Skip[]
    /** What other programs left among what was asked about. */
    readonly metadata: SkippedMetadata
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
 * Refuses a name that matches nothing in the folder or the library, or only what is skipped. Returns a test for whether a file is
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
    // Named outright, or a folder with nothing else in it. There can be very many files and names, so each file looks its names up.
    const refused = new Set<string>()
    for (const file of [...input.skipped.files, ...input.skipped.closedFolders]) {
        const key = pathKey(file)
        namesOf(file).filter(name => name === key || unmatched.has(name)).forEach(name => refused.add(name))
    }
    if (refused.size > 0) {
        throw nameSkipped([...named].filter(([key]) => refused.has(key)).map(([, name]) => name))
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
    const metadata = metadataOf({files: input.skipped.files.filter(isSelected), closedFolders: input.skipped.closedFolders.filter(isSelected)})
    return {edited, unknown, skipped, metadata, isNamed: file => exactly.has(pathKey(file))}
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

/** The plan's new and changed samples, as they are found. */
class Recording {
    readonly ingests: DraftIngest[] = []
    readonly refused: LibraryPath[] = []
    /** Named new files that are where the library has a sample. */
    readonly ofOthers: LibraryPath[] = []
    /** The same where that sample does not belong on this machine. */
    readonly notHeld: LibraryPath[] = []
    /** The files taken in that only their place connects with a sample. */
    readonly uncertain: LibraryPath[] = []
    /** Paths of the library as it will be. */
    private readonly library: Occupancy
    private readonly disk: UnrecordedFiles
    private readonly copies: CopyNames

    constructor(private readonly input: PlanInput, private readonly selected: Selected,
        private readonly sourceOf: (path: LibraryPath) => string) {
        this.library = occupancyOf(input.records.values())
        this.disk = new UnrecordedFiles(input.scan, input.skipped)
        this.copies = new CopyNames('edited copy', {
            isBelowFile: (path, file) => this.library.isBelowFile(path) || this.disk.isBelowFile(path, file),
            isFree: (path, file) => this.library.isFree(path) && this.disk.isFree(path, file),
        }, input.records.size + 2 * this.disk.count)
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
        const {records, part} = this.input
        const isHeld = [...this.library.others(file)].some(id => part.holds(records.get(id)?.path ?? file))
        if (this.selected.isNamed(file)) {
            (isHeld ? this.ofOthers : this.notHeld).push(file)
        } else {
            this.selected.skipped.push({path: file, reason: isHeld ? 'sample-there' : 'sample-not-held'})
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
    const {edited, unknown, skipped, metadata} = selected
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

    const {ingests, refused, ofOthers, notHeld, uncertain} = recording
    const skippedThere = ofOthers.filter(file => isOnList(file, true))
    if (skippedThere.length > 0) {
        throw new ManagerError('PATH_TAKEN', `The library has a sample at ${skippedThere.map(p => JSON.stringify(p)).join(', ')}, and does not take in `
            + 'files with such names, which other programs leave. To have the sample in its place, move it elsewhere, and then sync or make a change',
        skippedThere)
    }
    if (ofOthers.length > 0) {
        throw new ManagerError('PATH_TAKEN', `The library has a sample of its own at ${ofOthers.map(p => JSON.stringify(p)).join(', ')}. `
            + 'Give your file another name and record it under that; then the sample is put in its place', ofOthers)
    }
    if (notHeld.length > 0) {
        throw new ManagerError('PATH_TAKEN', `The library has a sample of its own at ${notHeld.map(p => JSON.stringify(p)).join(', ')}, which this `
            + 'machine does not hold. If your file has another sound, give it another name and record it under that. If it is the same, there is '
            + 'nothing to record. This tells which: sample-library status', notHeld)
    }
    if (refused.length > 0) {
        throw pathTaken(refused)
    }
    if (ingests.length + skipped.length === 0) {
        throw new ManagerError('NOTHING_TO_DO', `There is nothing to record${skippedToo(metadata)}`, op.paths)
    }
    const kind = ingests.length > newFiles ? 'edit' : 'add'
    return assemblePlan(op, input, {kind, ingests, skipped, metadata, uncertain, summary: `Record ${samples(ingests.length)}`})
}
