import {Dirent} from "node:fs"
import {lstat, readdir} from "node:fs/promises"
import path from "node:path"
import {hashFile, isUnreadable} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {errorCode, mapLimited} from "@/manager/files"
import {FolderEntry, FolderState} from "@/manager/folder-state"
import {pathKey} from "@/manager/paths"
import {isRecordablePath} from "@/manager/record"
import {LibraryPath} from "@/manager/types"

/** An ordinary file in the sample folder. */
export interface DiskFile {
    /** Its name on disk, relative to the folder: the Unicode form and letter case may differ from any record. */
    readonly name: string
    /** The same name in NFC. */
    readonly path: LibraryPath
    readonly size: number
    readonly mtimeMs: number
}

export interface FolderListing {
    readonly files: readonly DiskFile[]
    /** Names on disk of the folders below the top. */
    readonly folders: readonly string[]
    /** Names on disk of links, sockets, names that cannot be library paths, and files whose names clash in NFC. */
    readonly unsupported: readonly string[]
}

export interface EditedFile {
    readonly path: LibraryPath
    /** Its name on disk, relative to the folder, if that is spelled otherwise. */
    readonly onDisk?: string
    readonly base: FolderEntry
}

export interface FolderScan {
    /** Files in the state that are not in the folder. */
    readonly missing: readonly LibraryPath[]
    readonly edited: readonly EditedFile[]
    /** Files the state does not know. */
    readonly unknown: readonly LibraryPath[]
    /** As they are named on disk. */
    readonly unsupported: readonly string[]
}

/**
 * Told the name, below the folder, of a file or folder that cannot be read. A caller that gives this goes on
 * without it; others get the error, since what is in it must not look as if it were gone.
 */
export type OnUnreadable = (name: string) => void

/** What stands for the hash of a file that cannot be read. */
export const UNREADABLE_HASH = 'unreadable'

/** True if the error says that this cannot be read and the caller wants to hear of that and go on. */
function isReported(error: unknown, name: string, onUnreadable?: OnUnreadable): boolean {
    if (!onUnreadable || !isUnreadable(error)) {
        return false
    }
    onUnreadable(name === '' ? '.' : name.normalize('NFC'))
    return true
}

/** Hashes files of a folder; '' for one that is gone and UNREADABLE_HASH for one that is reported. */
export function tolerantHash(folder: string, onUnreadable: OnUnreadable): (file: string) => Promise<string> {
    return async file => {
        try {
            return (await hashFile(file)).hash
        } catch (e) {
            if (isGone(e)) {
                return ''
            }
            if (isReported(e, path.relative(folder, file), onUnreadable)) {
                return UNREADABLE_HASH
            }
            throw e
        }
    }
}

const FOLDERS_AT_ONCE = 8
const FILES_AT_ONCE = 8

export function isIgnored(entry: Dirent): boolean {
    return entry.name === '.DS_Store' && entry.isFile()
}

/** Whether an error means that a listed name cannot be found again, either gone or not valid UTF-8. */
function isGone(error: unknown): boolean {
    return errorCode(error) === 'ENOENT'
}

/** Null if it is gone, or no longer a file. A name that is not UTF-8 is listed with replacement characters and never found. */
async function look(folder: string, name: string, onUnreadable?: OnUnreadable): Promise<DiskFile | null> {
    try {
        const stats = await lstat(path.join(folder, name))
        return stats.isFile() ? {name, path: name.normalize('NFC'), size: stats.size, mtimeMs: stats.mtimeMs} : null
    } catch (e) {
        if (isGone(e) || isReported(e, name, onUnreadable)) {
            return null
        }
        throw e
    }
}

async function entriesOf(folder: string, name: string, onUnreadable?: OnUnreadable): Promise<Dirent[] | null> {
    try {
        return await readdir(path.join(folder, name), {withFileTypes: true})
    } catch (e) {
        if (name === '' && (isGone(e) || errorCode(e) === 'ENOTDIR')) {
            throw new ManagerError('FOLDER_UNAVAILABLE', `There is no sample folder at ${folder}`, [folder])
        }
        if (isGone(e) || isReported(e, name, onUnreadable)) {
            return null
        }
        throw e
    }
}

async function listOne(folder: string, name: string, onUnreadable?: OnUnreadable): Promise<FolderListing> {
    const entries = await entriesOf(folder, name, onUnreadable)
    if (entries === null) {
        return {files: [], folders: [], unsupported: name.includes('\uFFFD') ? [name] : []}
    }
    const names: string[] = []
    const folders: string[] = []
    const unsupported: string[] = []
    for (const entry of entries) {
        const child = name === '' ? entry.name : `${name}/${entry.name}`
        if (isIgnored(entry)) {
            continue
        }
        if (!(entry.isFile() || entry.isDirectory()) || !isRecordablePath(child.normalize('NFC'))) {
            unsupported.push(child)
        } else if (entry.isFile()) {
            names.push(child)
        } else {
            folders.push(child)
        }
    }
    const files: DiskFile[] = []
    const found = await mapLimited(names, FILES_AT_ONCE, child => look(folder, child, onUnreadable))
    found.forEach((file, index) => {
        if (file) {
            files.push(file)
        } else if (names[index].includes('\uFFFD')) {
            unsupported.push(names[index])
        }
    })
    return {files, folders, unsupported}
}

/** Everything in the sample folder, in one walk. Links are never followed. `.DS_Store` files are left out. */
export async function listFolder(folder: string, onUnreadable?: OnUnreadable): Promise<FolderListing> {
    const files: DiskFile[] = []
    const folders: string[] = []
    const unsupported: string[] = []
    for (let level = ['']; level.length > 0;) {
        const next: string[] = []
        for (const found of await mapLimited(level, FOLDERS_AT_ONCE, name => listOne(folder, name, onUnreadable))) {
            found.files.forEach(file => files.push(file))
            found.folders.forEach(name => next.push(name))
            found.unsupported.forEach(name => unsupported.push(name))
        }
        next.forEach(name => folders.push(name))
        level = next
    }
    const count = new Map<LibraryPath, number>()
    files.forEach(file => count.set(file.path, (count.get(file.path) ?? 0) + 1))
    const single: DiskFile[] = []
    for (const file of files) {
        if (count.get(file.path) === 1) {
            single.push(file)
        } else {
            unsupported.push(file.name)
        }
    }
    return {files: single, folders, unsupported}
}

function groupByKey<T>(items: Iterable<T>, pathOf: (item: T) => LibraryPath): Map<string, T[]> {
    const groups = new Map<string, T[]>()
    for (const item of items) {
        const key = pathKey(pathOf(item))
        const group = groups.get(key)
        if (group) {
            group.push(item)
        } else {
            groups.set(key, [item])
        }
    }
    return groups
}

/**
 * The file that is each path: the one with exactly that name in NFC, or else, among the files and paths
 * left over, the only one that differs just by letter case. Paths without a file are left out.
 */
export function locate(files: readonly DiskFile[], paths: Iterable<LibraryPath>): Map<LibraryPath, DiskFile> {
    const byPath = new Map(files.map(file => [file.path, file]))
    const located = new Map<LibraryPath, DiskFile>()
    const rest: LibraryPath[] = []
    for (const wanted of paths) {
        const file = byPath.get(wanted)
        if (file) {
            located.set(wanted, file)
            byPath.delete(wanted)
        } else {
            rest.push(wanted)
        }
    }
    if (rest.length === 0 || byPath.size === 0) {
        return located
    }
    const filesByKey = groupByKey(byPath.values(), file => file.path)
    for (const [key, group] of groupByKey(rest, wanted => wanted)) {
        const candidates = filesByKey.get(key) ?? []
        if (group.length === 1 && candidates.length === 1) {
            located.set(group[0], candidates[0])
        }
    }
    return located
}

/** Whether the file has the size and time the entry gives, which makes an edit unlikely but not impossible. */
export function looksUnchanged(file: DiskFile, entry: FolderEntry): boolean {
    return file.size === entry.size && file.mtimeMs === entry.mtimeMs
}

const hashOfFile = async (file: string): Promise<string> => (await hashFile(file)).hash

export function hashDiskFiles(folder: string, files: readonly DiskFile[],
    hash: (file: string) => Promise<string> = hashOfFile): Promise<string[]> {
    return mapLimited(files, FILES_AT_ONCE, file => hash(path.join(folder, file.name)))
}

export interface ScanOptions {
    readonly rehashAll?: boolean
    /** Gives the hash of a file, for a caller that must go on past one it cannot read. */
    readonly hash?: (file: string) => Promise<string>
    readonly onUnreadable?: OnUnreadable
}

/** Compares the folder with the state. Only files whose size or time changed are read, unless `rehashAll`. */
export async function scanFolder(
    folder: string, state: FolderState, options: ScanOptions = {}): Promise<FolderScan> {
    return scanListing(folder, await listFolder(folder, options.onUnreadable), state, options)
}

/** scanFolder for a folder that has been listed already. */
export async function scanListing(folder: string, listing: FolderListing, state: FolderState,
    options: ScanOptions = {}): Promise<FolderScan> {
    const located = locate(listing.files, state.entries.keys())
    const missing: LibraryPath[] = []
    const doubtful: {path: LibraryPath; base: FolderEntry; file: DiskFile}[] = []
    for (const [wanted, base] of state.entries) {
        const file = located.get(wanted)
        if (!file) {
            missing.push(wanted)
        } else if (options.rehashAll || !looksUnchanged(file, base)) {
            doubtful.push({path: wanted, base, file})
        }
    }
    const hashes = await hashDiskFiles(folder, doubtful.map(({file}) => file), options.hash)
    const known = new Set(located.values())
    return {
        missing,
        edited: doubtful.filter(({base}, index) => hashes[index] !== base.hash)
            .map(({path, base, file: {name}}) => ({path, ...name === path ? {} : {onDisk: name}, base})),
        unknown: listing.files.filter(file => !known.has(file)).map(file => file.path),
        unsupported: listing.unsupported,
    }
}
