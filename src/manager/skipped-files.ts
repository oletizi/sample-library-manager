/**
 * The files and folders that other programs leave beside samples. They are no part of the library: they are skipped wherever a folder is
 * read, and stay on the disk. To skip more, add to these lists, in small letters. What is on them is no part of the format: another
 * machine can have other lists, and a path that is recorded as a sample is followed whatever its name.
 */
import {Dirent} from "node:fs"
import {ManagerError} from "@/manager/errors"
import {ancestors, isUnder, pathKey} from "@/manager/paths"
import {LibraryPath, SampleRecord} from "@/manager/types"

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

export const skippedText = (count: number): string =>
    `Skipped ${count} ${count === 1 ? 'file' : 'files'} that other programs left (such as .asd)`

/** For the end of a message that there is nothing to do. */
export const skippedToo = (count: number): string => count === 0 ? '' : `. ${skippedText(count)}`

/** Refuses names that the owner gave outright. */
export function nameSkipped(names: readonly string[]): ManagerError {
    return new ManagerError('BAD_PATH', `Not taken into the library: ${names.map(name => JSON.stringify(name)).join(', ')}. Files and folders with `
        + 'such names are what other programs leave beside samples, so the library skips them', names)
}

/**
 * Refuses a new place in the library if the owner gives a name on the list to the file, or to a folder that it is in. `from` is where it is
 * now, if it is in the library: a name that it has there already is no new one.
 */
export function requireOwnName(to: LibraryPath, isFile: boolean, from?: LibraryPath): void {
    const parts = to.split('/')
    const isRefused = parts.some((part, index) => {
        const isNamed = isFile && index === parts.length - 1 ? isSkippedFile(part) : isSkippedFolder(part)
        return isNamed && !(from !== undefined && isUnder(from, parts.slice(0, index + 1).join('/')))
    })
    if (isRefused) {
        throw nameSkipped([to])
    }
}
