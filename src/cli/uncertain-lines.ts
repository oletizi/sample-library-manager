/** How it is put into words that a file was matched with a sample by its place only. */
import path from "node:path"
import {quoted} from "@/cli/args"
import {plain} from "@/cli/plain"
import {LibraryPath} from "@/manager/types"

const ABOUT = 'Edited but not recorded, and matched with a sample only by its place: the record of what was last written to '
    + 'the folder was lost, so each of these may be an edit of the sample at that path, but also of another sample, or a '
    + 'file of your own'

/** What to type about one file. Only absolute paths mean the same to the shell's mv and to us, wherever they are typed. */
function commandLines(folder: string, file: LibraryPath): string[] {
    const full = path.join(folder, file)
    const renamed = path.join(path.dirname(full), '<new name>')
    return [
        '      If it is an edit of the sample at that path, which then gets this audio:',
        `        sample-library record ${quoted(full)}`,
        '      If it is not, give the file a name that is not in use, and it becomes a sample of its own:',
        `        mv -i ${quoted(full)} ${quoted(renamed)}`,
        `        sample-library record ${quoted(renamed)}`,
    ]
}

/** A title, every one of the files, and what to type about the first. */
export function uncertainGroup(folder: string, files: readonly LibraryPath[]): string[] {
    if (files.length === 0) {
        return []
    }
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const example = files.find(file => commandLines(folder, file).every(line => plain(line) === line))
    return [
        `${ABOUT} (${files.length}):`, ...files.map(file => `  ${file}`),
        ...example === undefined ? [] : [`    For ${example}, listen to it, then type`, ...commandLines(folder, example)],
    ]
}

/** What `record` says of such files before it takes them in. */
export function uncertainWarning(files: readonly LibraryPath[]): string {
    const [first, ...others] = files
    return `${first}${others.length === 0 ? ' was' : ` and ${others.length} more were`} matched with a sample only by its `
        + 'place, and may be something else than an edit of it (see sample-library status).'
}
