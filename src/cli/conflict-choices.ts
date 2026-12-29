/**
 * What the owner can type about a conflict. As long as the library and its folder are as they were when that was worked
 * out, no command is refused for what is in them. Nor is a later one of several: nothing is deleted or moved away for a move
 * that is then refused. So a path where any folder is on the disk is never the target of a move, whatever is in that folder,
 * unless its samples are moved away first and it goes with them. A sample with an edit that is not recorded cannot be
 * deleted, so where that would be needed, recording the edit is offered instead: it changes the conflict, and what can be
 * done is then worked out anew.
 */
import {FolderOnDisk} from "@/cli/at-skipped"
import {FolderScan} from "@/manager/folder-scanner"
import {Occupancy} from "@/manager/occupancy"
import {isUnder, pathKey} from "@/manager/paths"
import {canGoTo, occupancyOf} from "@/manager/planner"
import {isRefusedName} from "@/manager/skipped-files"
import {Conflict, LibraryPath, SampleRecord} from "@/manager/types"
import {UnrecordedFiles} from "@/manager/unrecorded"

/** One command. Where the owner has to think of a path, that is null. */
export type Step =
    | {readonly command: 'resolve' | 'rm' | 'record'; readonly path: LibraryPath}
    | {readonly command: 'mv'; readonly path: LibraryPath; readonly to: LibraryPath | null}

export interface Choice {
    /** What it is for. */
    readonly label: string
    /** To be typed one after another. */
    readonly steps: readonly Step[]
}

/** What the library and its folder hold. */
export interface Surroundings {
    /** The live samples. */
    readonly samples: readonly SampleRecord[]
    readonly scan: FolderScan
    /** Those of the paths of samples that were edited twice, and of the other places of moved ones, where a folder is on the disk, and what that holds. */
    readonly folders: ReadonlyMap<LibraryPath, FolderOnDisk>
    /** Those of them where a file is that other programs left, or below one, or in a folder of theirs that is closed. The scan is silent about it. */
    readonly skipped: ReadonlySet<LibraryPath>
}

/** Why a sample cannot be moved to a path as things are. */
type Obstacle =
    | {readonly kind: 'listed' | 'nested' | 'folder' | 'bare-folder' | 'unrecorded' | 'skipped'}
    | {readonly kind: 'sample'; readonly holder: LibraryPath}

function findObstacle(moving: SampleRecord, to: LibraryPath, {samples, scan, folders, skipped}: Surroundings,
    occupancy: Occupancy): Obstacle | null {
    const {id: self, path: from} = moving
    if (isRefusedName(to, true, from)) {
        return {kind: 'listed'}
    }
    if (pathKey(from) !== pathKey(to) && (isUnder(from, to) || isUnder(to, from))) {
        return {kind: 'nested'}
    }
    const holder = samples.find(({id, path}) => id !== self && isUnder(to, path))
    // An edit of the sample that is there goes wherever that goes.
    if (new UnrecordedFiles(scan).blocks(to, id => id === self || id === holder?.id)) {
        return {kind: 'unrecorded'}
    }
    if (!canGoTo(to, self, occupancy)) {
        return holder === undefined ? {kind: 'folder'} : {kind: 'sample', holder: holder.path}
    }
    if (skipped.has(to) && holder === undefined && pathKey(from) !== pathKey(to)) {
        return {kind: 'skipped'}
    }
    return folders.has(to) ? {kind: 'bare-folder'} : null
}

const LISTED = 'a name that other programs give to files of their own'
const UNRECORDED = 'where a file is that is not recorded'

const bareFolder = (found: FolderOnDisk | undefined): string => found === 'empty'
    ? 'where a folder is that holds no samples, unless you remove that first' : 'where a folder is that holds no samples, but other files or folders'

/** Why the copy cannot take the name of its sample once that is deleted, if so. */
function obstacleToReplace(path: LibraryPath, copy: LibraryPath, {samples, scan, folders}: Surroundings): string | null {
    if (isRefusedName(path, true, copy)) {
        return LISTED
    }
    const own = new Set(samples.filter(record => record.path === path || record.path === copy).map(({id}) => id))
    if (new UnrecordedFiles(scan).blocks(path, id => own.has(id))) {
        return UNRECORDED
    }
    // It is not the sample's, so it is still there once that is deleted.
    return folders.has(path) ? bareFolder(folders.get(path)) : null
}

/** Nothing is to be deleted for a move that would then be refused. */
function choiceToReplace(path: LibraryPath, copy: LibraryPath, around: Surroundings): Choice {
    const obstacle = obstacleToReplace(path, copy, around)
    return {
        label: obstacle === null ? `to put ${copy} in place of ${path}`
            : `${copy} cannot go to ${path}, ${obstacle}; to delete ${path} and move ${copy} to another place`,
        steps: [{command: 'rm', path}, {command: 'mv', path: copy, to: obstacle === null ? path : null}],
    }
}

function choicesToMove(sample: SampleRecord, to: LibraryPath, around: Surroundings, occupancy: Occupancy): readonly Choice[] {
    const {path} = sample
    const obstacle = findObstacle(sample, to, around, occupancy)
    const move: Step = {command: 'mv', path, to}
    const elsewhere = (reason: string): Choice =>
        ({label: `it cannot go to ${to}, ${reason}; to move it to another place`, steps: [{command: 'mv', path, to: null}]})
    switch (obstacle?.kind) {
        case undefined:
            return [{label: `to move it to ${to}`, steps: [move]}]
        case 'listed':
            return [elsewhere(LISTED)]
        case 'nested':
            return [elsewhere('as one of the two places is inside the other')]
        case 'unrecorded':
            return [elsewhere(UNRECORDED)]
        case 'skipped':
            return [elsewhere('where a file of another program is in the way, or a folder of one that cannot be read')]
        case 'bare-folder':
            return [elsewhere(bareFolder(around.folders.get(to)))]
        case 'folder': {
            const found = around.folders.get(to)
            // The samples would leave it, but the folder would still be there.
            return found === 'stays' ? [elsewhere('which is a folder with samples, and stays there without them, as it holds other files or folders too')]
                : [elsewhere('which is a folder with samples'), ...found === 'empty' ? [] : [
                    {label: `to move that folder away and use ${to}`, steps: [{command: 'mv', path: to, to: null}, move]} as const,
                ]]
        }
        case 'sample': {
            const {holder} = obstacle
            const reason = pathKey(holder) === pathKey(to) ? 'where another sample is' : `as ${holder} is a sample and not a folder`
            // It is not that sample's, whose file is missing then, so it would still be there without that.
            return around.folders.has(to) ? [elsewhere(`${reason}, and where a folder is on the disk`)] : [elsewhere(reason),
                {label: `to move ${holder} away and use ${to}`, steps: [{command: 'mv', path: holder, to: null}, move]},
                {label: `to delete ${holder} and use ${to}`, steps: [{command: 'rm', path: holder}, move]}]
        }
    }
}

/** The choices as if nothing in the folder were edited. */
function allChoices(conflict: Conflict, around: Surroundings): readonly Choice[] {
    const {path} = conflict
    // Resolving can accept other conflicts too. Only the command itself lists them all.
    const accept = (label: string): Choice => ({label, steps: [{command: 'resolve', path}]})
    switch (conflict.kind) {
        case 'edited-twice':
            return [accept('to keep every version'), ...conflict.copies.flatMap((copy): Choice[] => [
                {label: `to delete ${copy}`, steps: [{command: 'rm', path: copy}]},
                choiceToReplace(path, copy, around),
            ])]
        case 'moved-twice': {
            const occupancy = occupancyOf(around.samples)
            // There is none if it was moved or deleted since the conflict was found. Then it cannot be moved from here.
            const sample = around.samples.find(record => pathKey(record.path) === pathKey(path))
            return [accept('to leave it here'), ...sample === undefined ? []
                : conflict.others.flatMap(other => choicesToMove(sample, other, around, occupancy))]
        }
        case 'name-taken':
            return [accept('to keep this name'), {label: 'to give it another', steps: [{command: 'mv', path, to: null}]}]
        case 'same-sample':
            return [accept('to take this off the list')]
        case 'edited-and-deleted':
            return [accept('to keep it'), {label: 'to delete it', steps: [{command: 'rm', path}]}]
    }
}

export function choicesFor(conflict: Conflict, around: Surroundings): readonly Choice[] {
    const unrecorded = new UnrecordedFiles(around.scan)
    const editsIn = ({command, path}: Step): readonly LibraryPath[] => {
        const sample = command === 'rm' ? around.samples.find(record => pathKey(record.path) === pathKey(path)) : undefined
        return sample === undefined ? [] : unrecorded.editsOf(sample.id)
    }
    /** Whether it would delete a sample whose file may have an edit that nobody can see, which is refused. */
    const isRefused = ({command, path}: Step): boolean => command === 'rm' && around.scan.unjudged.some(({base}) =>
        around.samples.some(record => record.id === base.id && pathKey(record.path) === pathKey(path)))
    // Status tells of those files in a group of their own.
    const choices = allChoices(conflict, around).filter(({steps}) => !steps.some(isRefused))
    const edited = new Set(choices.flatMap(({steps}) => steps.flatMap(editsIn)))
    return [
        ...choices.filter(({steps}) => steps.every(step => editsIn(step).length === 0)),
        ...[...edited].map((file): Choice => ({
            label: `${file} has an edit that is not recorded, and until it is, its sample cannot be deleted. To record it, and then see status again`,
            steps: [{command: 'record', path: file}],
        })),
    ]
}
