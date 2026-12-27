/** How it is put into words that a file was matched with a sample by its place only. */
import path from "node:path"
import {quoted} from "@/cli/args"
import {plain} from "@/cli/plain"
import {EditedFile} from "@/manager/folder-scanner"
import {LibraryPath} from "@/manager/types"

const ABOUT = 'Edited but not recorded, and matched with a sample only by its place: the record of what was last written to '
    + 'the folder was lost, so each of these may be an edit of the sample at that path, but also of another sample, or a '
    + 'file of your own'

const UNTYPABLE = 'There is no command to show, as each of these names has a character that cannot be shown here: rename the '
    + 'file first, by which it counts as a new file of your own'

/** What to type about one file. Only absolute paths mean the same to the shell's mv and to us, wherever they are typed. */
function commandLines(folder: string, {path: file, onDisk = file}: EditedFile): string[] {
    // The disk may tell letter cases apart, so the shell needs the name as it is there.
    const full = path.join(folder, onDisk)
    const renamed = path.join(path.dirname(full), '<new name>')
    return [
        // Which of the two depends on the versions that the sample has had, which only `record` looks up.
        '      If it is an edit of the sample at that path, record it. Then either that sample gets this audio, or the file '
            + 'is kept beside it as an "(edited copy)". If the sample was deleted, the file becomes a new sample:',
        `        sample-library record ${quoted(full)}`,
        '      If it is not, give the file a name that is not in use, and it becomes a sample of its own:',
        `        mv -i ${quoted(full)} ${quoted(renamed)}`,
        `        sample-library record ${quoted(renamed)}`,
    ]
}

/** A title, every one of the files, and what to type about the first. */
export function uncertainGroup(folder: string, files: readonly EditedFile[]): string[] {
    if (files.length === 0) {
        return []
    }
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const example = files.find(file => commandLines(folder, file).every(line => plain(line) === line))
    return [
        `${ABOUT} (${files.length}):`, ...files.map(file => `  ${file.path}`),
        ...example === undefined ? [`    ${UNTYPABLE}`]
            : [`    For ${example.path}, listen to it, then type`, ...commandLines(folder, example)],
    ]
}

/** What `record` says of such files before it takes them in. */
export function uncertainWarning(files: readonly LibraryPath[]): string {
    const [first, ...others] = files
    return `${first}${others.length === 0 ? ' was' : ` and ${others.length} more were`} matched with a sample only by its `
        + 'place, and may be something else than an edit of it (see sample-library status).'
}
