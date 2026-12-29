/** How it is put into words that a file was matched with a sample by its place only. */
import path from "node:path"
import {quoted} from "@/cli/args"
import {plain} from "@/cli/plain"
import {EditedFile} from "@/manager/folder-scanner"
import {isOnList} from "@/manager/skipped-files"
import {LibraryPath} from "@/manager/types"

const ABOUT = 'Edited but not recorded, and matched with a sample only by its place: the record of what was last written to '
    + 'the folder was lost, so each of these may be an edit of the sample at that path, but also of another sample, or a '
    + 'file of your own'

const UNTYPABLE = 'There is no command to show, as each of these names has a character that cannot be shown here'
const UNTYPABLE_OWN = `${UNTYPABLE}: rename the file first, by which it counts as a new file of your own`
/** Under another name in the same place it could be skipped, and then nothing would tell of it any more. */
const UNTYPABLE_LISTED = `${UNTYPABLE}. To keep the audio, move the file out of the library folder, give it a name that other programs do not `
    + 'use for files of their own, such as one that ends in .wav, and add it from there with: sample-library add'

/** What to type if the file is something else than an edit. */
function otherwiseLines(file: LibraryPath, full: string): string[] {
    if (isOnList(file, true)) {
        const moved = quoted('<a folder outside the library>/<new name>')
        return [
            '      If it is not, the library cannot take it in where it is, as that is a name that other programs give to files of their own, or a '
                + 'folder of theirs, and it skips new files there. So move it out of the library, under a name that is not such a one (one that '
                + 'ends in .wav, for example), and add it from there. It becomes a sample of its own:',
            `        mv -i ${quoted(full)} ${moved}`,
            `        sample-library add ${moved}`,
        ]
    }
    const renamed = quoted(path.join(path.dirname(full), '<new name>'))
    return [
        '      If it is not, give the file a name that is not in use, and it becomes a sample of its own:',
        `        mv -i ${quoted(full)} ${renamed}`,
        `        sample-library record ${renamed}`,
    ]
}

/** What to type about one file. Only absolute paths mean the same to the shell's mv and to us, wherever they are typed. */
function commandLines(folder: string, {path: file, onDisk = file}: EditedFile): string[] {
    // The disk may tell letter cases apart, so the shell needs the name as it is there.
    const full = path.join(folder, onDisk)
    return [
        // Which of the two depends on the versions that the sample has had, which only `record` looks up.
        '      If it is an edit of the sample at that path, record it. Then either that sample gets this audio, or the file '
            + 'is kept beside it as an "(edited copy)". If the sample was deleted, the file becomes a new sample:',
        `        sample-library record ${quoted(full)}`,
        ...otherwiseLines(file, full),
    ]
}

/** What to type about the first of these. */
function exampleLines(folder: string, files: readonly EditedFile[], untypable: string): string[] {
    if (files.length === 0) {
        return []
    }
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const example = files.find(file => commandLines(folder, file).every(line => plain(line) === line))
    return example === undefined ? [`    ${untypable}`] : [`    For ${example.path}, listen to it, then type`, ...commandLines(folder, example)]
}

/** A title, every one of the files, and what to type about the first, and about the first whose name other programs use. */
export function uncertainGroup(folder: string, files: readonly EditedFile[]): string[] {
    if (files.length === 0) {
        return []
    }
    return [
        `${ABOUT} (${files.length}):`, ...files.map(file => `  ${file.path}`),
        ...exampleLines(folder, files.filter(file => !isOnList(file.path, true)), UNTYPABLE_OWN),
        ...exampleLines(folder, files.filter(file => isOnList(file.path, true)), UNTYPABLE_LISTED),
    ]
}

/** What `record` says of such files before it takes them in. */
export function uncertainWarning(files: readonly LibraryPath[]): string {
    const [first, ...others] = files
    return `${first}${others.length === 0 ? ' was' : ` and ${others.length} more were`} matched with a sample only by its `
        + 'place, and may be something else than an edit of it (see sample-library status).'
}
