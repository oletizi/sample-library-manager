/** How it is put into words that a file of the owner's is where the library has a sample. */
import path from "node:path"
import {quoted} from "@/cli/args"
import {plain} from "@/cli/plain"
import {FolderScan} from "@/manager/folder-scanner"
import {FileInTheWay} from "@/manager/library-status"
import {ancestors, isUnder, pathKey, toLibraryPath} from "@/manager/paths"
import {isOnList} from "@/manager/skipped-files"
import {LibraryPath} from "@/manager/types"

/** One kind of files that are in the way. */
interface Kind {
    readonly title: string
    /** For when no command can be shown. */
    readonly untypable: string
    /** What to type about one, given the whole path of what has to go, and its path in the library. */
    readonly commandsFor: (old: string, name: LibraryPath) => readonly string[]
    /** Whether one of the commands is enough. */
    readonly isChoice?: true
}

const ALIKE = '(names that differ only in letter case count as the same)'
const UNTYPABLE = 'There is no command to show, as each of these names has a character that cannot be shown here'

const OWN: Kind = {
    title: `Files of yours where the library has a sample of its own ${ALIKE}. `
        + 'Give the file another name and record it, and the sample is put in its place',
    untypable: `${UNTYPABLE}: rename the file, then run: sample-library record`,
    commandsFor: old => {
        const renamed = quoted(path.join(path.dirname(old), '<new name>'))
        return [`mv -i ${quoted(old)} ${renamed}`, `sample-library record ${renamed}`]
    },
}

/** Nothing is to be put where these are, but they cannot be recorded as they are. */
const OWN_NOT_HELD: Kind = {
    ...OWN,
    title: `Files of yours where the library has a sample of its own, which this machine does not hold ${ALIKE}. Give the file another `
        + 'name and record it; it then leaves the folder, unless its sample is in a folder that is held',
}

const SAME = `Files that have the very sound of the sample that the library has there, which this machine does not hold ${ALIKE}. `
    + 'There is nothing to record. '
const holdAround = (old: string): string => `sample-library hold ${quoted(path.dirname(old))}`

const SAME_STORED: Kind = {
    title: `${SAME}Its audio is stored, so the file can be removed, or the folder that it is in can be held`,
    untypable: `${UNTYPABLE}: remove the file, or hold the folder that it is in`,
    commandsFor: old => [`rm -i ${quoted(old)}`, holdAround(old)],
    isChoice: true,
}

/**
 * Here the file may be the only sound copy. To hold the folder keeps the file, but does not store its audio. An import does, from outside
 * the library, and from the same path there it asks for no choice. The file itself is only copied.
 */
const SAME_NOT_SOUND: Kind = {
    title: `${SAME}The stored copy of its audio is missing or damaged, and this file has the right audio, so do not remove it. An import of a `
        + 'copy of it stores the audio again',
    untypable: `${UNTYPABLE}: copy the file to a new folder outside the library, into the same folders there as here, and import that folder`,
    commandsFor: (old, name) => {
        const outside = '<a new folder outside the library>'
        const into = quoted(path.join(outside, path.dirname(name)))
        return [`mkdir -p ${into}`, `cp -n ${quoted(old)} ${into}`, `sample-library import ${quoted(outside)}`]
    },
}

/** Recording these is refused, whatever other name on the list they get. */
const SKIPPED: Kind = {
    title: `Files that other programs left where the library has a sample ${ALIKE}. The library does not take in files with such names. `
        + 'Move the file elsewhere, and the next sync or change puts the sample in its place',
    untypable: `${UNTYPABLE}: move the file elsewhere, then run: sample-library sync`,
    commandsFor: old => [`mv -i ${quoted(old)} ${quoted('<a folder outside the library>')}`, 'sample-library sync'],
}

/**
 * What has to go: if the sample needs the name of a folder that the file is in, it is that folder. Always as the file's path has it:
 * where a disk tells upper from lower case, the name as the sample has it can be that of the sample's own file.
 */
const toMove = ({path: file, samples: [sample]}: FileInTheWay): LibraryPath =>
    isUnder(file, sample) ? toLibraryPath(file.split('/').slice(0, sample.split('/').length).join('/')) : file

/** Only absolute paths mean the same to the shell's mv and to us, wherever they are typed. */
const commandLines = (folder: string, file: FileInTheWay, {commandsFor}: Kind): readonly string[] =>
    commandsFor(path.join(folder, toMove(file)), toMove(file))

function line({path: file, samples: [sample, ...others]}: FileInTheWay): string {
    const more = others.length === 0 ? '' : ` and ${others.length} more`
    return file === sample ? `  ${file}` : `  ${file} (the sample is ${sample}${more})`
}

/** A title, every one of the files, and what to type about the first. */
function groupOf(folder: string, files: readonly FileInTheWay[], kind: Kind, isShared: (file: FileInTheWay) => boolean): string[] {
    if (files.length === 0) {
        return []
    }
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const alone = files.filter(file => !isShared(file))
    const example = alone.find(file => commandLines(folder, file, kind).every(command => plain(command) === command))
    const [shared] = files.filter(isShared)
    return [
        `${kind.title} (${files.length}):`, ...files.map(line),
        ...example === undefined && alone.length === 0 ? [`    ${plain(toMove(shared))} holds other files too, which are told of apart. `
            + 'See to those first, and then look at the status again']
            : example === undefined ? [`    ${kind.untypable}`]
            : [`    For ${example.path}, type${kind.isChoice ? ' one of these' : ''}`, ...commandLines(folder, example, kind).map(command => `      ${command}`)],
    ]
}

export function inTheWayGroup(folder: string, files: readonly FileInTheWay[], scan: FolderScan): string[] {
    const isSkipped = ({path: file}: FileInTheWay): boolean => isOnList(file, true)
    const others = [...scan.unknown.filter(name => !isOnList(name, true)), ...scan.unsupported,
        ...[...scan.edited, ...scan.unjudged, ...scan.unreadable].map(each => each.path)]
    // A folder that is moved out of the library takes all with it, and what is the owner's own would be out of sight.
    const holdsOthers = new Set(others.flatMap(name => ancestors(pathKey(name))))
    const isShared = (file: FileInTheWay): boolean => toMove(file) !== file.path && holdsOthers.has(pathKey(toMove(file)))
    const [own, skipped] = [files.filter(file => !isSkipped(file)), files.filter(isSkipped)]
    const idle = skipped.filter(({notHeld}) => notHeld)
    return [
        ...groupOf(folder, own.filter(({notHeld}) => !notHeld), OWN, () => false),
        ...groupOf(folder, own.filter(({notHeld, sameAudio}) => notHeld && sameAudio === undefined), OWN_NOT_HELD, () => false),
        ...groupOf(folder, own.filter(({sameAudio}) => sameAudio === 'stored'), SAME_STORED, () => false),
        ...groupOf(folder, own.filter(({sameAudio}) => sameAudio === 'not sound'), SAME_NOT_SOUND, () => false),
        ...groupOf(folder, skipped.filter(({notHeld}) => !notHeld), SKIPPED, isShared),
        ...idle.length === 0 ? [] : [`Files that other programs left where the library has a sample which this machine does not hold; they can stay (${
            idle.length}):`, ...idle.map(line)],
    ]
}
