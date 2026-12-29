/** Compares an older copy of the samples with the library, and works out what the library lacks. */
import path from "node:path"
import {CopyNames, isCopyName} from "@/manager/copy-names"
import {ManagerError} from "@/manager/errors"
import {findMoves, Moves} from "@/manager/import-moves"
import {ancestors, pathKey} from "@/manager/paths"
import {assemblePlan, DraftIngest, DraftPlan, OperationOf, PlanInput, samples} from "@/manager/planner"
import {
    Comparison, ContentHash, ElsewhereFile, ElsewhereGroup, FolderChoice, ImportChoice, LibraryPath, SampleDelta, SampleId, SampleRecord,
    SourceFile,
} from "@/manager/types"
import {cannotRead} from "@/manager/unreadable"
import {UnrecordedFiles} from "@/manager/unrecorded"

/** A file of the older copy that was read. */
export interface ReadFile extends SourceFile {
    /** Its absolute path, as the disk spells it. */
    readonly source: string
}

export interface ImportInput extends PlanInput {
    readonly files: readonly ReadFile[]
    /** The folders in the older copy. */
    readonly folders: readonly string[]
    /** What came, went or changed while all was read. */
    readonly changed: readonly string[]
    /** What is there that cannot be a sample, or cannot be read. */
    readonly unusable: readonly string[]
    /** How many files that other programs left were skipped. */
    readonly metadataFiles: number
    /** Every content that each sample has had. */
    readonly versions: ReadonlyMap<SampleId, ReadonlySet<ContentHash>>
    /** Of the contents of the files, those whose stored copy was read just now and is sound. */
    readonly held: ReadonlySet<ContentHash>
    /** Whether this machine is an archive. Then only what is `held` counts as archived here, and not what has the right name. */
    readonly isArchive: boolean
    /** What other archives have confirmed; null if none is known. */
    readonly inOtherArchives: ReadonlySet<ContentHash> | null
    /** What is wrong with the lists of that, and what to do. */
    readonly archivedLists: readonly string[]
}

const NOTHING_CHOSEN: ReadonlySet<ImportChoice> = new Set()

/** What was chosen for the files in a folder: the deepest folder that is named above them, or is it, decides alone. */
export function chosenFor(choices: readonly FolderChoice[]): (folder: LibraryPath) => ReadonlySet<ImportChoice> {
    const byKey = new Map<string, Set<ImportChoice>>()
    for (const {folder, choice} of choices) {
        const key = pathKey(folder)
        byKey.set(key, new Set([...byKey.get(key) ?? [], choice]))
    }
    return folder => {
        const key = pathKey(folder)
        for (const name of [key, ...ancestors(key).reverse(), '']) {
            const found = byKey.get(name)
            if (found) {
                return found
            }
        }
        return NOTHING_CHOSEN
    }
}

function requireSensible(choices: readonly FolderChoice[], folders: readonly string[]): void {
    const known = new Set(['', ...folders.map(pathKey)])
    const absent = [...new Set(choices.map(({folder}) => folder).filter(folder => !known.has(pathKey(folder))))]
    if (absent.length > 0) {
        throw new ManagerError('BAD_CHOICE', `There is no such folder in the older copy: ${absent.map(name => JSON.stringify(name)).join(', ')}`,
            absent)
    }
    const either = new Map<string, ImportChoice>()
    for (const {folder, choice} of choices.filter(each => each.choice !== 'moved')) {
        const key = pathKey(folder)
        if ((either.get(key) ?? choice) !== choice) {
            throw new ManagerError('BAD_CHOICE', `The files in ${JSON.stringify(folder === '' ? '.' : folder)} cannot both be left and be `
                + 'taken in as copies', [folder])
        }
        either.set(key, choice)
    }
}

function comparePaths(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

const folderOf = (file: LibraryPath): LibraryPath => {
    const folder = path.posix.dirname(file)
    return folder === '.' ? '' : folder
}

/** What the files are, before anything is moved or given a place. */
interface Sorted {
    readonly same: number
    readonly older: readonly LibraryPath[]
    readonly fresh: readonly ReadFile[]
    readonly elsewhere: readonly ReadFile[]
    /** Samples that a file shows to be where they belong. */
    readonly staying: ReadonlySet<SampleId>
}

function groupByContent(live: readonly SampleRecord[]): ReadonlyMap<ContentHash, readonly SampleRecord[]> {
    const groups = new Map<ContentHash, SampleRecord[]>()
    for (const sample of live) {
        const group = groups.get(sample.content.hash)
        if (group) {
            group.push(sample)
        } else {
            groups.set(sample.content.hash, [sample])
        }
    }
    return groups
}

function sortFiles(files: readonly ReadFile[], live: readonly SampleRecord[], byContent: ReadonlyMap<ContentHash, readonly SampleRecord[]>,
                   {versions}: ImportInput, isKnown: (hash: ContentHash) => boolean): Sorted {
    const byPath = new Map(live.map(sample => [pathKey(sample.path), sample]))
    const staying = new Set<SampleId>()
    let same = 0
    const [older, fresh, elsewhere]: [LibraryPath[], ReadFile[], ReadFile[]] = [[], [], []]
    /** The samples that go beside another, by content, so that they are not searched among all with that content. */
    const besides = new Map([...byContent].map(([hash, group]) => [hash, group.filter(sample => pathKey(sample.path).includes('(other version'))]))
    for (const file of files) {
        const {path: name, content: {hash}} = file
        const there = byPath.get(pathKey(name))
        const beside = besides.get(hash)?.find(sample => isCopyName(sample.path, name, 'other version'))
        if (there?.content.hash === hash) {
            same++
            staying.add(there.id)
        } else if (there && versions.get(there.id)?.has(hash)) {
            older.push(name)
            staying.add(there.id)
        } else if (beside) {
            same++
            staying.add(beside.id)
        } else if (isKnown(hash)) {
            elsewhere.push(file)
        } else {
            fresh.push(file)
        }
    }
    return {same, older, fresh, elsewhere, staying}
}

/** The places that new files get, given out in the order of the calls. */
class Places {
    readonly ingests: DraftIngest[] = []
    readonly besides: {path: LibraryPath; as: LibraryPath}[] = []
    readonly unusable: LibraryPath[] = []
    private readonly names: CopyNames

    constructor(private readonly input: ImportInput, private readonly moves: Moves<ReadFile>, private readonly unrecorded: UnrecordedFiles) {
        const {result} = moves
        this.names = new CopyNames('other version', {
            isBelowFile: name => result.isBelowFile(name) || unrecorded.isBelowFile(name, ''),
            isFree: name => this.isFree(name),
        }, input.records.size + input.files.length + unrecorded.count)
    }

    /** True if the file got its own path. */
    place({path: name, source}: ReadFile): boolean {
        if (this.isFree(name)) {
            this.create(source, name)
            return true
        }
        const hidden = this.unrecorded.hiddenBy(name)
        if (hidden?.kind === 'folder') {
            // No name in there would be of use.
            throw cannotRead([hidden])
        }
        const as = this.names.find(name, name)
        if (as === null) {
            this.unusable.push(name)
        } else {
            this.create(source, as)
            this.besides.push({path: name, as})
        }
        return false
    }

    private isFree(name: LibraryPath): boolean {
        return this.moves.result.isFree(name) && !this.unrecorded.blocks(name, this.moves.isMoving)
    }

    private create(source: string, at: LibraryPath): void {
        const id = this.input.newId()
        this.moves.result.add(id, at)
        this.ingests.push({source, record: {id, path: at, deleted: false}})
    }
}

function groupFiles(files: readonly {readonly file: ElsewhereFile; readonly choice: ImportChoice | null}[]): readonly ElsewhereGroup[] {
    const groups = new Map<string, {folder: LibraryPath; choice: ImportChoice | null; files: ElsewhereFile[]}>()
    for (const {file, choice} of files) {
        const folder = folderOf(file.path)
        const key = `${choice} ${folder}`
        const group = groups.get(key) ?? {folder, choice, files: []}
        groups.set(key, group)
        group.files.push(file)
    }
    return [...groups.values()]
}

/** Says nothing of where the older copy is: this goes into the history, which other machines get. */
function summaryOf(imported: number, moved: number): string {
    if (moved === 0) {
        return `Import ${samples(imported)}, from an older copy`
    }
    return imported === 0 ? `Move ${samples(moved)}, as in an older copy` : `Import ${samples(imported)} and move ${moved}, from an older copy`
}

export function planImport(op: OperationOf<'import'>, input: ImportInput): DraftPlan {
    const {records, versions, held, changed, metadataFiles, isArchive, inOtherArchives, archivedLists} = input
    requireSensible(op.choices, input.folders)
    const files = [...input.files].sort((a, b) => comparePaths(a.path, b.path) || comparePaths(a.source, b.source))
    const live = [...records.values()].filter(({deleted}) => !deleted).sort((a, b) => comparePaths(a.path, b.path))
    const known = new Set([...records.values()].map(({content}) => content.hash))
    versions.forEach(contents => contents.forEach(hash => known.add(hash)))
    const byContent = groupByContent(live)
    const {same, older, fresh, elsewhere, staying} = sortFiles(files, live, byContent, input, hash => known.has(hash))

    const chosen = chosenFor(op.choices)
    const choicesOf = new Map(elsewhere.map(file => [file, chosen(folderOf(file.path))]))
    const isChosen = (file: ReadFile, choice: ImportChoice): boolean => choicesOf.get(file)?.has(choice) === true
    const unrecorded = new UnrecordedFiles(input.scan, input.skipped)
    const movesInput = {live, staying, unrecorded}
    const moves = findMoves(elsewhere.filter(file => isChosen(file, 'moved')), movesInput)
    const choiceOf = new Map(elsewhere.map((file): [ReadFile, ImportChoice | null] => [file, moves.sampleOf.has(file) ? 'moved'
        : isChosen(file, 'copies') ? 'copies' : isChosen(file, 'leave') ? 'leave' : null]))
    const open = elsewhere.filter(file => choiceOf.get(file) === null)
    const possible = open.length === 0 ? null
        : findMoves(elsewhere.filter(file => isChosen(file, 'moved') || choicesOf.get(file)?.size === 0), movesInput)

    const places = new Places(input, moves, unrecorded)
    const added: LibraryPath[] = []
    const isFresh = new Set(fresh)
    for (const file of files.filter(each => isFresh.has(each) || choiceOf.get(each) === 'copies')) {
        if (places.place(file) && isFresh.has(file)) {
            added.push(file.path)
        }
    }
    const deltas = [...moves.sampleOf].map(([file, before]): SampleDelta => ({before, after: {...before, path: file.path}}))
    const unusable = [...input.unusable, ...places.unusable].sort()
    const pathsOf = new Map([...byContent].map(([hash, group]) => [hash, group.map(sample => sample.path)]))
    const isElsewhere = ({content}: ReadFile): boolean => inOtherArchives?.has(content.hash) === true
    const isHeld = ({content}: ReadFile): boolean => held.has(content.hash)
    const comparison: Comparison = {
        files: files.length, metadataFiles, changed, isArchive, archivedLists,
        same, older, added, besides: places.besides, unusable, notHeld: files.filter(file => !isHeld(file)).map(file => file.path),
        elsewhere: groupFiles(elsewhere.map(file => {
            const choice = choiceOf.get(file) ?? null
            const noMove = (choice === null ? possible : moves)?.reasonOf.get(file) ?? null
            return {choice, file: {path: file.path, at: pathsOf.get(file.content.hash) ?? [], noMove}}
        })),
        // Without any file it is more likely that a disk is not connected than that there is nothing to keep.
        allHeld: files.length > 0 && unusable.length + changed.length === 0 && files.every(file => isHeld(file) && known.has(file.content.hash)),
        notArchived: isArchive || inOtherArchives ? files.filter(file => !(isElsewhere(file) || (isArchive && isHeld(file)))).length : null,
        notInOtherArchives: inOtherArchives && files.filter(file => !isElsewhere(file)).length,
    }
    return assemblePlan(op, input, {
        kind: 'add', deltas, ingests: places.ingests, comparison, metadataFiles, summary: summaryOf(places.ingests.length, deltas.length),
        sources: files.map(({path: name, content, seen}) => ({path: name, content, seen})),
    })
}
