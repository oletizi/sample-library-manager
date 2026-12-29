/**
 * The files and folders that other programs leave beside samples. They are no part of the library: they are skipped wherever a folder is
 * read, and stay on the disk. To skip more, add to these lists, in small letters. What is on them is no part of the format: another
 * machine can have other lists, and a path that is recorded as a sample is followed whatever its name.
 */
import {Dirent} from "node:fs"
import {ManagerError} from "@/manager/errors"
import {ancestors, pathKey} from "@/manager/paths"
import {LibraryPath, SampleRecord, SkippedMetadata} from "@/manager/types"

/** Files with just this name: of macOS, of Windows, and of Native Instruments. */
const FILES: ReadonlySet<string> = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.metadata'])
/** Files with a name that begins like this: of macOS, on disks that cannot keep all it notes of a file. */
const BEGINNING = '._'
/** Files with this ending: of Ableton Live, Native Instruments, REAPER, Adobe, and Sound Forge. */
const ENDINGS: ReadonlySet<string> = new Set(['.asd', '.db-conch', '.reapeaks', '.pkf', '.sfk'])
/** Folders with all that is in them: of Ableton Live, and artwork and a database of Native Instruments. */
const FOLDERS: ReadonlySet<string> = new Set(['ableton project info', 'ableton folder info', 'paresources'])

export function isSkippedFile(name: string): boolean {
    if (name.startsWith(BEGINNING)) {
        return true
    }
    const small = name.toLowerCase()
    const dot = small.lastIndexOf('.')
    return FILES.has(small) || (dot !== -1 && ENDINGS.has(small.slice(dot)))
}

export const isSkippedFolder = (name: string): boolean => FOLDERS.has(name.toLowerCase())

/** Going by the name alone. Links and special files are never skipped. */
export const isSkipped = (entry: Dirent): boolean =>
    entry.isFile() ? isSkippedFile(entry.name) : entry.isDirectory() && isSkippedFolder(entry.name)

/** The Finder makes it anew in every folder that it shows, so nobody is told of it, and it goes with a folder that is emptied. */
export const isOfFinder = (entry: Dirent): boolean => entry.name === '.DS_Store' && entry.isFile()

/** Gives the paths that are followed though their names are on the list, among any others. Asked once, and only if such a name is met. */
export type FollowedPaths = () => Iterable<LibraryPath> | Promise<Iterable<LibraryPath>>

/** For folders outside the library. */
export const NOTHING_FOLLOWED: FollowedPaths = () => []

/** What the tool has written to the sample folder, and where samples belong. */
export function followedIn(entries: ReadonlyMap<LibraryPath, unknown>, records: {values(): Iterable<SampleRecord>}): FollowedPaths {
    return function* () {
        yield* entries.keys()
        for (const {path, deleted} of records.values()) {
            if (!deleted) {
                yield path
            }
        }
    }
}

/** Tells of a name whether a followed path is there, or below it, or needs a folder there. */
export type IsConcerned = (name: string) => boolean

/** Gives the same test each time, for which the paths are gathered when it is first asked for. */
export function concernedBy(followed: FollowedPaths): () => Promise<IsConcerned> {
    let known: Promise<IsConcerned> | null = null
    async function gather(): Promise<IsConcerned> {
        const [files, folders] = [new Set<string>(), new Set<string>()]
        for (const name of await followed()) {
            const key = pathKey(name)
            files.add(key)
            for (let end = key.lastIndexOf('/'); end !== -1 && !folders.has(key.slice(0, end)); end = key.lastIndexOf('/', end - 1)) {
                folders.add(key.slice(0, end))
            }
        }
        return name => {
            const key = pathKey(name)
            return files.has(key) || folders.has(key) || ancestors(key).some(folder => files.has(folder))
        }
    }
    return () => known ??= gather()
}

/** What a listing skipped, by name on disk. */
export interface SkippedNames {
    /** Without `.DS_Store`. */
    readonly files: readonly string[]
    /** The skipped folders that cannot be read, so that what is in them is not known. */
    readonly closedFolders: readonly string[]
}

export const NONE_SKIPPED: SkippedNames = {files: [], closedFolders: []}
export const NO_METADATA: SkippedMetadata = {metadataFiles: 0, unreadableMetadataFolders: []}

export const metadataOf = ({files, closedFolders}: SkippedNames): SkippedMetadata =>
    ({metadataFiles: files.length, unreadableMetadataFolders: closedFolders.map(name => name.normalize('NFC')).sort()})

export const skippedText = (count: number): string =>
    `Skipped ${count} ${count === 1 ? 'file' : 'files'} that other programs left (such as .asd)`

const NAMED = 5

/** To follow whatever is said of all other files. Empty if every skipped folder could be read. */
export function unknownText({unreadableMetadataFolders: folders}: SkippedMetadata): string {
    if (folders.length === 0) {
        return ''
    }
    const names = folders.slice(0, NAMED).join(', ') + (folders.length > NAMED ? ` and ${folders.length - NAMED} more` : '')
    return folders.length === 1 ? `It is not known what is in this folder of another program, as it cannot be read: ${names}`
        : `It is not known what is in these ${folders.length} folders of other programs, as they cannot be read: ${names}`
}

/** For the end of a message that there is nothing to do. */
export const skippedToo = (metadata: SkippedMetadata): string =>
    [metadata.metadataFiles === 0 ? '' : skippedText(metadata.metadataFiles), unknownText(metadata)]
        .filter(text => text !== '').map(text => `. ${text}`).join('')

/** Refuses names that the owner gave outright. */
export function nameSkipped(names: readonly string[]): ManagerError {
    return new ManagerError('BAD_PATH', `Not taken into the library: ${names.map(name => JSON.stringify(name)).join(', ')}. Files and folders with `
        + 'such names are what other programs leave beside samples, so the library skips them', names)
}

/** Whether the name of a file or folder in the library, or of a folder that it is in, is on the list. */
export function isOnList(name: LibraryPath, isFile: boolean): boolean {
    const parts = name.split('/')
    return parts.some((part, index) => isFile && index === parts.length - 1 ? isSkippedFile(part) : isSkippedFolder(part))
}

/**
 * Whether it is refused that the owner gives this path to a file or folder. `from` is where that is now, if it is in the library: if that
 * is on the list already, as another machine may have recorded it, nothing is brought under the list.
 */
export const isRefusedName = (to: LibraryPath, isFile: boolean, from?: LibraryPath): boolean =>
    isOnList(to, isFile) && !(from !== undefined && isOnList(from, isFile))

/** Refuses what `isRefusedName` says. */
export function requireOwnName(to: LibraryPath, isFile: boolean, from?: LibraryPath): void {
    if (isRefusedName(to, isFile, from)) {
        throw nameSkipped([to])
    }
}
