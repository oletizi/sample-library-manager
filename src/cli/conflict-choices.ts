/** What the owner can type about a conflict, so that every command does what is said of it. */
import {isConflictUnder} from "@/manager/conflicts"
import {FolderScan} from "@/manager/folder-scanner"
import {isUnder, pathKey} from "@/manager/paths"
import {conflictCount} from "@/manager/planner"
import {Conflict, LibraryPath, SampleRecord} from "@/manager/types"
import {UnrecordedFiles} from "@/manager/unrecorded"

/** One command. Where the owner has to think of a path, that is null. */
export type Step =
    | {readonly command: 'resolve' | 'rm'; readonly path: LibraryPath}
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
}

/** Why a sample cannot be moved to a path as things are. */
type Obstacle =
    | {readonly kind: 'nested' | 'folder' | 'unrecorded'}
    | {readonly kind: 'sample'; readonly holder: LibraryPath}

function findObstacle(from: LibraryPath, to: LibraryPath, {samples, scan}: Surroundings): Obstacle | null {
    if (pathKey(from) !== pathKey(to) && (isUnder(from, to) || isUnder(to, from))) {
        return {kind: 'nested'}
    }
    const moving = samples.find(({path}) => pathKey(path) === pathKey(from))
    if (new UnrecordedFiles(scan).blocks(to, id => id === moving?.id)) {
        return {kind: 'unrecorded'}
    }
    const others = samples.filter(sample => sample !== moving)
    const holder = others.find(({path}) => isUnder(to, path))
    if (holder !== undefined) {
        return {kind: 'sample', holder: holder.path}
    }
    return others.some(({path}) => isUnder(path, to)) ? {kind: 'folder'} : null
}

function choicesToMove(path: LibraryPath, to: LibraryPath, around: Surroundings): readonly Choice[] {
    const obstacle = findObstacle(path, to, around)
    const move: Step = {command: 'mv', path, to}
    const elsewhere = (reason: string): Choice =>
        ({label: `it cannot go to ${to}, ${reason}; to move it to another place`, steps: [{command: 'mv', path, to: null}]})
    switch (obstacle?.kind) {
        case undefined:
            return [{label: `to move it to ${to}`, steps: [move]}]
        case 'nested':
            return [elsewhere('as one of the two places is inside the other')]
        case 'unrecorded':
            return [elsewhere('where a file is that is not recorded')]
        case 'folder':
            return [elsewhere('which is a folder with samples'),
                {label: `to move that folder away and use ${to}`, steps: [{command: 'mv', path: to, to: null}, move]}]
        case 'sample': {
            const {holder} = obstacle
            return [elsewhere(pathKey(holder) === pathKey(to) ? 'where another sample is' : `as ${holder} is a sample and not a folder`),
                {label: `to move ${holder} away and use ${to}`, steps: [{command: 'mv', path: holder, to: null}, move]},
                {label: `to delete ${holder} and use ${to}`, steps: [{command: 'rm', path: holder}, move]}]
        }
    }
}

/** `all` are the conflicts of the library, since accepting this one can accept others with it. */
export function choicesFor(conflict: Conflict, all: readonly Conflict[], around: Surroundings): readonly Choice[] {
    const {path} = conflict
    const accepted = all.filter(other => isConflictUnder(other, path)).length
    const accept = (label: string): Choice => ({
        label: accepted > 1 ? `${label} (accepts all ${conflictCount(accepted)} there)` : label, steps: [{command: 'resolve', path}],
    })
    switch (conflict.kind) {
        case 'edited-twice':
            return [accept('to keep every version'), ...conflict.copies.flatMap((copy): Choice[] => [
                {label: `to delete ${copy}`, steps: [{command: 'rm', path: copy}]},
                {label: `to put ${copy} in place of ${path}`, steps: [{command: 'rm', path}, {command: 'mv', path: copy, to: path}]},
            ])]
        case 'moved-twice':
            return [accept('to leave it here'), ...conflict.others.flatMap(other => choicesToMove(path, other, around))]
        case 'name-taken':
            return [accept('to keep this name'), {label: 'to give it another', steps: [{command: 'mv', path, to: null}]}]
        case 'same-sample':
            return [accept('to take this off the list')]
        case 'edited-and-deleted':
            return [accept('to keep it'), {label: 'to delete it', steps: [{command: 'rm', path}]}]
    }
}
