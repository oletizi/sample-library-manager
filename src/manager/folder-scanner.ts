import {Dirent} from "node:fs"
import {lstat, readdir} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, mapLimited} from "@/manager/files"
import {FolderEntry, FolderState} from "@/manager/folder-state"
import {pathKey} from "@/manager/paths"
import {isRecordablePath} from "@/manager/record"
import {concernedBy, FollowedPaths, followedIn, IsConcerned, isOfFinder, isSkipped, NONE_SKIPPED, SkippedNames} from "@/manager/skipped-files"
import {ContentHash, LibraryPath} from "@/manager/types"
import {asUnreadable, findUnreadable, hashIfReadable, hiddenBy, Unreadable} from "@/manager/unreadable"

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
    /** Files and folders that could not be looked at. What is in such a folder is in none of the other lists. */
    readonly unreadable: readonly Unreadable[]
    /** Names on disk of files and folders that were listed, but were not there any more when they were looked at. */
    readonly gone: readonly string[]
    /** What other programs left. It is in none of the other lists, nor are the skipped folders that could be read. */
    readonly skipped: SkippedNames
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
    /** New files, files that may be edited, and folders, that cannot be read. */
    readonly unreadable: readonly Unreadable[]
    /** Files in the state of which `unreadable` keeps it unknown whether they are edited, or there at all. */
    readonly unjudged: readonly Omit<EditedFile, 'onDisk'>[]
}

const FOLDERS_AT_ONCE = 8
const FILES_AT_ONCE = 8

/** Whether an error means that a listed name cannot be found again, either gone or not valid UTF-8. */
function isGone(error: unknown): boolean {
    return errorCode(error) === 'ENOENT'
}

/** Null if it is gone, or no longer a file. A name that is not UTF-8 is listed with replacement characters and never found. */
async function look(folder: string, name: string): Promise<DiskFile | Unreadable | null> {
    try {
        const stats = await lstat(path.join(folder, name))
        return stats.isFile() ? {name, path: name.normalize('NFC'), size: stats.size, mtimeMs: stats.mtimeMs} : null
    } catch (e) {
        const unreadable = asUnreadable(e, name, 'file')
        if (!unreadable && !isGone(e)) {
            throw e
        }
        return unreadable
    }
}

async function entriesOf(folder: string, name: string): Promise<Dirent[] | Unreadable | null> {
    try {
        return await readdir(path.join(folder, name), {withFileTypes: true})
    } catch (e) {
        if (name === '' && (isGone(e) || errorCode(e) === 'ENOTDIR')) {
            throw new ManagerError('FOLDER_UNAVAILABLE', `There is no sample folder at ${folder}`, [folder])
        }
        const unreadable = asUnreadable(e, name, 'folder')
        if (!unreadable && !isGone(e)) {
            throw e
        }
        return unreadable
    }
}

/** A folder to list. */
interface ToList {
    readonly name: string
    /** Whether it is a skipped folder, or in one. Then only what a followed path has to do with is told of. */
    readonly isSkipped: boolean
    /** Whether a followed path has to do with it. Always so for one that is not skipped. */
    readonly isTold: boolean
}

interface Listed extends Omit<FolderListing, 'folders'> {
    readonly folders: readonly ToList[]
}

async function listOne(folder: string, {name, isSkipped: isInSkipped, isTold}: ToList, concerned: () => Promise<IsConcerned>,
    onListed: (name: string) => void): Promise<Listed> {
    const entries = await entriesOf(folder, name)
    if ((entries === null || 'kind' in entries) && !isTold) {
        return {files: [], folders: [], unsupported: [], unreadable: [], gone: [], skipped: {files: [], closedFolders: entries === null ? [] : [name]}}
    }
    if (entries === null || 'kind' in entries) {
        const isUnsupported = entries === null && name.includes('\uFFFD')
        return {
            files: [], folders: [], unsupported: isUnsupported ? [name] : [],
            unreadable: entries === null ? [] : [entries], gone: entries === null && !isUnsupported ? [name] : [], skipped: NONE_SKIPPED,
        }
    }
    onListed(name)
    const isConcerned = isInSkipped || entries.some(entry => isSkipped(entry) && !isOfFinder(entry)) ? await concerned() : null
    const names: string[] = []
    const folders: ToList[] = []
    const unsupported: string[] = []
    const unreadable: Unreadable[] = []
    const skipped: string[] = []
    for (const entry of entries) {
        const child = name === '' ? entry.name : `${name}/${entry.name}`
        if (isOfFinder(entry)) {
            continue
        }
        const isLeft = isInSkipped || isSkipped(entry)
        if (isLeft && !isConcerned?.(child)) {
            if (entry.isDirectory()) {
                folders.push({name: child, isSkipped: true, isTold: false})
            } else {
                skipped.push(child)
            }
        } else if (!(entry.isFile() || entry.isDirectory()) || !isRecordablePath(child.normalize('NFC'))) {
            unsupported.push(child)
        } else if (entry.isFile()) {
            names.push(child)
        } else {
            folders.push({name: child, isSkipped: isLeft, isTold: true})
        }
    }
    const files: DiskFile[] = []
    const gone: string[] = []
    const found = await mapLimited(names, FILES_AT_ONCE, child => look(folder, child))
    found.forEach((file, index) => {
        if (file && 'kind' in file) {
            unreadable.push(file)
        } else if (file) {
            files.push(file)
        } else if (names[index].includes('\uFFFD')) {
            unsupported.push(names[index])
        } else {
            gone.push(names[index])
        }
    })
    return {files, folders, unsupported, unreadable, gone, skipped: {files: skipped, closedFolders: []}}
}

/**
 * Everything in the sample folder, in one walk. Links are never followed. What other programs left is only counted, except for what
 * is at a followed path. `onListed` is called with the name of each folder once that is listed, before anything in it is looked at.
 */
export async function listFolder(folder: string, followed: FollowedPaths,
    onListed: (name: string) => void = () => undefined): Promise<FolderListing> {
    const concerned = concernedBy(followed)
    const files: DiskFile[] = []
    const folders: string[] = []
    const unsupported: string[] = []
    const unreadable: Unreadable[] = []
    const gone: string[] = []
    const skipped: string[] = []
    const closedFolders: string[] = []
    for (let level: readonly ToList[] = [{name: '', isSkipped: false, isTold: true}]; level.length > 0;) {
        const next: ToList[] = []
        for (const found of await mapLimited(level, FOLDERS_AT_ONCE, each => listOne(folder, each, concerned, onListed))) {
            found.files.forEach(file => files.push(file))
            found.folders.forEach(each => next.push(each))
            found.unsupported.forEach(name => unsupported.push(name))
            found.unreadable.forEach(each => unreadable.push(each))
            found.gone.forEach(name => gone.push(name))
            found.skipped.files.forEach(name => skipped.push(name))
            found.skipped.closedFolders.forEach(name => closedFolders.push(name))
        }
        next.filter(({isTold}) => isTold).forEach(({name}) => folders.push(name))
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
    return {files: single, folders, unsupported, unreadable, gone, skipped: {files: skipped, closedFolders}}
}

/**
 * Refuses a listing in which something was gone when it was looked at. Under a new name it can have been passed over, with all that is
 * in it, and nothing else would tell of that. `where` is the folder that was listed, if the names are below that.
 */
export function requireNoneGone(gone: readonly string[], where = ''): void {
    if (gone.length > 0) {
        const names = [...gone].sort()
        throw new ManagerError('STALE_PLAN', `Renamed, moved or removed while the files${where && ` in ${where}`} were listed: `
            + `${names.map(name => JSON.stringify(name)).join(', ')}. So some files could be left out. Leave them alone and type the command again`, names)
    }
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

/** Null for each file that cannot be read. */
export function hashDiskFiles(folder: string, files: readonly DiskFile[],
    hash: (file: string) => Promise<ContentHash | null> = hashIfReadable): Promise<(ContentHash | null)[]> {
    return mapLimited(files, FILES_AT_ONCE, file => hash(path.join(folder, file.name)))
}

export interface ScanOptions {
    readonly rehashAll?: boolean
    /** Those of the state unless others are given. */
    readonly followed?: FollowedPaths
    /** Gives the hash of a file, or null if it cannot be read, for a caller that goes on past files that are gone. */
    readonly hash?: (file: string) => Promise<ContentHash | null>
}

/**
 * Compares the folder with the state. Only files whose size or time changed are read, unless `rehashAll`. Of the others it
 * is only found out whether they can be.
 */
export async function scanFolder(
    folder: string, state: FolderState, options: ScanOptions = {}): Promise<FolderScan> {
    const {followed = followedIn(state.entries, new Map())} = options
    return scanListing(folder, await listFolder(folder, followed), state, options)
}

/** scanFolder for a folder that has been listed already. */
export async function scanListing(folder: string, listing: FolderListing, state: FolderState,
    options: ScanOptions = {}): Promise<FolderScan> {
    const located = locate(listing.files, state.entries.keys())
    const isHidden = hiddenBy(listing.unreadable)
    const missing: LibraryPath[] = []
    const unjudged: {path: LibraryPath; base: FolderEntry}[] = []
    const doubtful: {path: LibraryPath; base: FolderEntry; file: DiskFile}[] = []
    const quiet: {path: LibraryPath; base: FolderEntry; file: DiskFile}[] = []
    for (const [wanted, base] of state.entries) {
        const file = located.get(wanted)
        if (!file) {
            if (isHidden(wanted)) {
                unjudged.push({path: wanted, base})
            } else {
                missing.push(wanted)
            }
        } else if (options.rehashAll || !looksUnchanged(file, base)) {
            doubtful.push({path: wanted, base, file})
        } else {
            quiet.push({path: wanted, base, file})
        }
    }
    const hashes = await hashDiskFiles(folder, doubtful.map(({file}) => file), options.hash)
    // Those that look unchanged are not read, but only asked about: an edit can keep the size and time.
    const shut = new Set((await findUnreadable(folder, quiet.map(({file}) => file.name))).map(each => each.path))
    const unread = [...doubtful.filter((_, index) => hashes[index] === null), ...quiet.filter(({file}) => shut.has(file.path))]
    const known = new Set(located.values())
    const others = listing.files.filter(file => !known.has(file))
    // Asked now, or `record` would find out only when it copies them, and then take in nothing at all.
    const closed = await findUnreadable(folder, others.map(file => file.name))
    const isClosed = new Set(closed.map(each => each.path))
    return {
        missing,
        edited: doubtful.filter(({base}, index) => hashes[index] !== null && hashes[index] !== base.hash)
            .map(({path, base, file: {name}}) => ({path, ...name === path ? {} : {onDisk: name}, base})),
        unknown: others.filter(file => !isClosed.has(file.path)).map(file => file.path),
        unsupported: listing.unsupported,
        unreadable: [...listing.unreadable, ...closed,
            ...unread.map(({path}): Unreadable => ({path, kind: 'file', isTooLong: false}))],
        unjudged: [...unjudged, ...unread.map(({path, base}) => ({path, base}))],
    }
}
