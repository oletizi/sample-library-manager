/** How it is put into words that a file of the owner's is where the library has a sample. */
import path from "node:path"
import {quoted} from "@/cli/args"
import {plain} from "@/cli/plain"
import {FileInTheWay} from "@/manager/library-status"
import {isUnder} from "@/manager/paths"
import {isOnList} from "@/manager/skipped-files"

/** One kind of files that are in the way. */
interface Kind {
    readonly title: string
    /** For when no command can be shown. */
    readonly untypable: string
    /** What to type about one, given what has to go. */
    readonly commandsFor: (old: string) => readonly string[]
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

/** Recording these is refused, whatever other name on the list they get. */
const SKIPPED: Kind = {
    title: `Files that other programs left where the library has a sample ${ALIKE}. The library does not take in files with such names. `
        + 'Move the file elsewhere, and the next sync or change puts the sample in its place',
    untypable: `${UNTYPABLE}: move the file elsewhere, then run: sample-library sync`,
    commandsFor: old => [`mv -i ${quoted(old)} ${quoted('<a folder outside the library>')}`, 'sample-library sync'],
}

/** Only absolute paths mean the same to the shell's mv and to us, wherever they are typed. */
function commandLines(folder: string, {path: file, samples: [sample]}: FileInTheWay, {commandsFor}: Kind): readonly string[] {
    // If the sample needs the name of a folder that the file is in, it is the folder that has to go.
    return commandsFor(path.join(folder, file !== sample && isUnder(file, sample) ? sample : file))
}

function line({path: file, samples: [sample, ...others]}: FileInTheWay): string {
    const more = others.length === 0 ? '' : ` and ${others.length} more`
    return file === sample ? `  ${file}` : `  ${file} (the sample is ${sample}${more})`
}

/** A title, every one of the files, and what to type about the first. */
function groupOf(folder: string, files: readonly FileInTheWay[], kind: Kind): string[] {
    if (files.length === 0) {
        return []
    }
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const example = files.find(file => commandLines(folder, file, kind).every(command => plain(command) === command))
    return [
        `${kind.title} (${files.length}):`, ...files.map(line),
        ...example === undefined ? [`    ${kind.untypable}`]
            : [`    For ${example.path}, type`, ...commandLines(folder, example, kind).map(command => `      ${command}`)],
    ]
}

export function inTheWayGroup(folder: string, files: readonly FileInTheWay[]): string[] {
    const isSkipped = ({path: file}: FileInTheWay): boolean => isOnList(file, true)
    return [...groupOf(folder, files.filter(file => !isSkipped(file)), OWN), ...groupOf(folder, files.filter(isSkipped), SKIPPED)]
}
