/** What is said about an older copy of the samples. */
import {quoted} from "@/cli/args"
import {group, resultLines} from "@/cli/output"
import {plain} from "@/cli/plain"
import {chosenFor} from "@/manager/import-planner"
import {ApplyResult} from "@/manager/sample-library"
import {Comparison, ElsewhereGroup, FolderChoice, ImportChoice, LibraryPath, Plan} from "@/manager/types"

const files = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`

/** Files of the folder that an import which records nothing does not write, but whatever updates the folder next. */
export interface Later {
    /** Samples whose audio was not here, and is once the import has stored it. */
    readonly placed: readonly LibraryPath[]
    /** Files that the owner removed by hand. They come back with that. */
    readonly broughtBack: readonly LibraryPath[]
}

/** A choice as it is typed. */
function optionFor(choice: ImportChoice, folder: LibraryPath): string {
    const word = quoted(folder === '' ? '.' : folder)
    return folder.startsWith('-') ? `--${choice}=${word}` : `--${choice} ${word}`
}

/** The folder, or the first one above it whose name is printed as it is, so that it can be typed. */
function typeable(folder: LibraryPath): LibraryPath {
    return plain(folder) === folder ? folder : typeable(folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '')
}

function reasonFor({at, noMove}: ElsewhereGroup['files'][number], isMoved: boolean): string {
    const where = at.length === 0 ? 'deleted from the library, or replaced there' : `in the library at ${at[0]}`
    if (noMove === null) {
        return isMoved ? `${where}, which can move only if files in other folders do too` : where
    }
    if (noMove === 'place-taken') {
        return `${where}, but something else is at the path that it has here`
    }
    return at.length === 0 ? where : `${where}, but no sample with that audio is left to move`
}

/** What can be typed for one folder. Whatever is offered leaves no choice open in it, unless it hangs on that for another folder. */
function openLines({folder: exact, files: found}: ElsewhereGroup, choices: readonly FolderChoice[]): string[] {
    const folder = typeable(exact)
    const [moved, copies, leave] = [optionFor('moved', folder), optionFor('copies', folder), optionFor('leave', folder)]
    const isMoved = chosenFor(choices)(exact).has('moved')
    const canMove = found.filter(file => file.noMove === null).length
    const [first] = found
    const both = [
        `    move the samples that can be, and add the rest as copies: ${moved} ${copies}`,
        `    move the samples that can be, and leave the rest: ${moved} ${leave}`,
    ]
    const either = [
        `    add them as copies: ${copies}`,
        `    leave the library as it is: ${leave}`,
    ]
    return [
        `  ${exact === '' ? '. (the top of the older copy)' : exact}: ${files(found.length)}${isMoved ? ' left over' : ''}, such as ${first.path} `
            + `(${reasonFor(first, isMoved)})`,
        ...isMoved ? both
            : canMove === found.length ? [`    move the samples to where these files are: ${moved}`, ...either]
                : canMove > 0 ? [...both, ...either] : either,
    ]
}

const OPEN = 'The library has the audio of these files elsewhere, or had it once. Add what applies to the command, for each of these folders. It '
    + 'holds for the folders below too, unless they are named themselves'

function choiceLines({elsewhere}: Comparison, choices: readonly FolderChoice[]): string[] {
    const open = elsewhere.filter(({choice}) => choice === null)
    return open.length === 0 ? [] : [`${OPEN} (${open.length}):`, ...open.flatMap(each => openLines(each, choices))]
}

const pathsWith = ({elsewhere}: Comparison, wanted: ImportChoice): readonly LibraryPath[] =>
    elsewhere.filter(({choice}) => choice === wanted).flatMap(each => each.files.map(file => file.path))

/** What would become of each file, and what has still to be chosen. */
export function comparisonLines({comparison, deltas, sources}: Plan & {readonly comparison: Comparison}, choices: readonly FolderChoice[],
                                folder: string): string[] {
    const {same, older, added, besides, unusable} = comparison
    const isBeside = new Set(besides.map(({path}) => path))
    return [
        `${files(sources.length)} read in ${folder}`,
        `In the library already: ${same}`,
        ...group('Earlier versions of samples that the library has, so there is nothing to do', older, true),
        ...group('New to the library, to be added', added, true),
        ...group('To be added beside the sample or file that is at their path', besides.map(({path, as}) => `${path} as ${as}`), true),
        ...group('Samples to be moved', deltas.map(({before, after}) => `${before?.path} -> ${after.path}`), true),
        ...group('To be added as copies', pathsWith(comparison, 'copies').filter(name => !isBeside.has(name)), true),
        ...group('Left as the library has them; the next import asks again', pathsWith(comparison, 'leave'), true),
        ...group('Cannot be taken in: links, special files, names that the library cannot have, files that cannot be read or are being changed, '
            + 'and files below what is a file in the library', unusable, true),
        ...choiceLines(comparison, choices),
    ]
}

/**
 * How the older copy stands, which the owner may go by when it is to be retired. So it says that everything is here only if
 * that is so, and never what to do with the older copy.
 */
export function standingLines(comparison: Comparison, folder: string): string[] {
    const {allHeld, added, besides, unusable, notHeld, notArchived} = comparison
    const copies = new Set(pathsWith(comparison, 'copies'))
    const unknown = [...added, ...besides.map(({path}) => path).filter(name => !copies.has(name))]
    const isUnusable = new Set(unusable)
    const lacking = new Set([...notHeld, ...unknown].filter(name => !isUnusable.has(name)))
    return [
        ...allHeld ? [`The audio of every file in ${folder} is in this machine's library.`] : [
            `Not every file in ${folder} has its audio in this machine's library:`,
            ...lacking.size === 0 ? [] : [`  ${files(lacking.size)} not taken in yet: ${notHeld.length} without a sound stored copy here, `
                + `${unknown.length} not in the history`],
            ...unusable.length === 0 ? [] : [`  ${files(unusable.length)} or folders that cannot be taken in, as listed`],
        ],
        notArchived === null ? 'No archive is known, so no other machine is sure to keep this audio.'
            : notArchived > 0 ? `No archive has confirmed the audio of ${files(notArchived)} of these yet; run: sample-library sync`
                : allHeld ? 'An archive has confirmed that it has the audio of all of them too.'
                    : 'An archive has confirmed that it has the audio of all files that could be read.',
    ]
}

/** `isDone` says whether the import has stored the audio already. */
export function laterLines({placed, broughtBack}: Later, isDone: boolean): string[] {
    return placed.length === 0 ? [] : [
        ...group(`Samples whose audio was not on this machine${isDone ? '' : ', and is once this import has stored it'}. This import leaves the library `
            + 'folder alone; they get their files with the next sync or recorded change', placed, true),
        ...group('Files that you removed from the library folder by hand, and that come back then too. To keep one removed, delete it from the library: '
            + 'sample-library rm', broughtBack, true),
    ]
}

/** `stored` is how many files had no sound stored copy of their audio before. */
export function importedLines(result: ApplyResult, stored: number, later: Later, folder: string): string[] {
    const {affected, comparison} = result
    const [first, ...others] = resultLines(result)
    return [
        affected > 0 ? first : stored > 0 ? `Nothing was recorded. The audio of ${files(stored)} was stored.` : 'Nothing was changed.',
        ...others,
        ...laterLines(later, true),
        ...comparison === null
            ? [`How ${folder} stands now is not known, as it could not be read again. To find out, run: sample-library import --dry-run ${quoted(folder)}`]
            : [
                ...group('Not taken in from the older copy', comparison.unusable, true),
                ...standingLines(comparison, folder),
            ],
    ]
}
