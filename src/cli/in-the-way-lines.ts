/** How it is put into words that a file of the owner's is where the library has a sample. */
import path from "node:path"
import {quoted} from "@/cli/args"
import {plain} from "@/cli/plain"
import {FileInTheWay} from "@/manager/library-status"
import {isUnder} from "@/manager/paths"

const ABOUT = 'Files of yours where the library has a sample of its own (names that differ only in letter case count as the same). '
    + 'Give the file another name and record it, and the sample is put in its place'

const UNTYPABLE = 'There is no command to show, as each of these names has a character that cannot be shown here: rename the '
    + 'file, then run: sample-library record'

/** What to type about one. Only absolute paths mean the same to the shell's mv and to us, wherever they are typed. */
function commandLines(folder: string, {path: file, samples: [sample]}: FileInTheWay): string[] {
    // If the sample needs the name of a folder that the file is in, it is the folder that has to go.
    const old = path.join(folder, file !== sample && isUnder(file, sample) ? sample : file)
    const renamed = path.join(path.dirname(old), '<new name>')
    return [`mv -i ${quoted(old)} ${quoted(renamed)}`, `sample-library record ${quoted(renamed)}`]
}

function line({path: file, samples: [sample, ...others]}: FileInTheWay): string {
    const more = others.length === 0 ? '' : ` and ${others.length} more`
    return file === sample ? `  ${file}` : `  ${file} (the sample is ${sample}${more})`
}

/** A title, every one of the files, and what to type about the first. */
export function inTheWayGroup(folder: string, files: readonly FileInTheWay[]): string[] {
    if (files.length === 0) {
        return []
    }
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const example = files.find(file => commandLines(folder, file).every(command => plain(command) === command))
    return [
        `${ABOUT} (${files.length}):`, ...files.map(line),
        ...example === undefined ? [`    ${UNTYPABLE}`]
            : [`    For ${example.path}, type`, ...commandLines(folder, example).map(command => `      ${command}`)],
    ]
}
