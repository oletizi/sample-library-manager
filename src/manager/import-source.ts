/** Reading an older copy of the samples, which is only ever read. Links in it are not followed. */
import {Stats} from "node:fs"
import {lstat, realpath, stat} from "node:fs/promises"
import path from "node:path"
import {hashFile} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {errorCode, identity, mapLimited} from "@/manager/files"
import {FolderListing, listFolder} from "@/manager/folder-scanner"
import {ReadFile} from "@/manager/import-planner"
import {Layout, statsIfAny} from "@/manager/layout"
import {requireOutside} from "@/manager/plan-input"
import {isRecordablePath} from "@/manager/record"
import {NOTHING_FOLLOWED} from "@/manager/skipped-files"
import {LibraryPath, OnImportProgress, Plan, SourceFile} from "@/manager/types"
import {asUnreadable, cannotRead} from "@/manager/unreadable"

export interface SourceReading {
    readonly files: readonly ReadFile[]
    /** Names on disk. */
    readonly folders: readonly string[]
    /** Names on disk of files and folders that were listed, but gone when they were looked at. */
    readonly gone: readonly string[]
    /** Names on disk of files that other programs left. They are not read, and nothing hangs on whether they change. */
    readonly skipped: readonly string[]
    /** What the listing alone showed to be unusable. */
    readonly listedUnusable: readonly string[]
    /** Links, special files, files with names that cannot be stored, and whatever cannot be read or changed while it was read. */
    readonly unusable: readonly string[]
    /** How each file looked when it was read, by its name on disk. Null if it could not be read, or changed meanwhile. */
    readonly marks: ReadonlyMap<string, string | null>
}

const FILES_AT_ONCE = 8

/** Changes with whatever is done to the file, also if its size and date are kept. */
const markOf = (stats: Stats): string => [identity(stats), stats.size, stats.mtimeMs, stats.ctimeMs].join(':')

const goneFrom = (folder: string): ManagerError =>
    new ManagerError('FOLDER_UNAVAILABLE', `There is no folder ${folder}. If it is on another disk, connect that first`, [folder])

/** The mark of a file as it is now, or null if it is gone or cannot be looked at. */
async function markNow(file: string): Promise<string | null> {
    try {
        const stats = await statsIfAny(lstat, file)
        return stats && markOf(stats)
    } catch (e) {
        if (asUnreadable(e, file, 'file')) {
            return null
        }
        throw e
    }
}

/** Refuses what is no folder, cannot be read, or overlaps with the library. Returns its real path. */
export async function requireSource(source: string, layout: Layout): Promise<string> {
    if (!(await statsIfAny(stat, source))?.isDirectory()) {
        throw goneFrom(source)
    }
    const folder = await realpath(source)
    await requireOutside([folder], layout, 'An older copy to import must be outside the library folder and its data, and not around them')
    return folder
}

/** The names of all ordinary files: listFolder leaves out those that differ only in their Unicode form, which some disks allow. */
async function namesOf(folder: string, {files, unsupported}: FolderListing): Promise<{names: readonly string[]; unusable: readonly string[]}> {
    const isFile = await mapLimited(unsupported, FILES_AT_ONCE, async name =>
        isRecordablePath(name.normalize('NFC')) && (await statsIfAny(lstat, path.join(folder, name)))?.isFile() === true)
    return {
        names: [...files.map(({name}) => name), ...unsupported.filter((_, index) => isFile[index])],
        unusable: unsupported.filter((_, index) => !isFile[index]),
    }
}

interface Names extends Pick<SourceReading, 'folders' | 'gone' | 'skipped' | 'listedUnusable'> {
    /** Of the ordinary files, on disk. */
    readonly files: readonly string[]
}

async function listSource(folder: string, onProgress: OnImportProgress): Promise<Names> {
    const listing = await listFolder(folder, NOTHING_FOLLOWED, name => onProgress({kind: 'listed', folder: name})).catch(e => {
        // The scanner would speak of the sample folder.
        if (e instanceof ManagerError && e.code === 'FOLDER_UNAVAILABLE') {
            throw goneFrom(folder)
        }
        if (errorCode(e) === 'ENOTDIR') {
            throw new ManagerError('STALE_PLAN', `A folder in ${folder} became something else while that was listed. Leave it alone and run `
                + 'the command again', [folder])
        }
        throw e
    })
    const closedTop = listing.unreadable.find(each => each.path === '.')
    if (closedTop) {
        throw cannotRead([{...closedTop, path: folder}], 'name another folder')
    }
    const {names, unusable} = await namesOf(folder, listing)
    const {folders, gone, skipped, unreadable} = listing
    return {files: names, folders, gone, skipped, listedUnusable: [...unusable, ...unreadable.map(each => each.path)]}
}

/**
 * Reads every file. Those that still look just as they did in an `earlier` reading are not read again, so that has to be recent.
 * One that is gone, cannot be read, or changes meanwhile is unusable, as nobody can tell what it holds.
 */
export async function readSource(folder: string, onProgress: OnImportProgress, earlier?: SourceReading): Promise<SourceReading> {
    const {files: names, folders, gone, skipped, listedUnusable} = await listSource(folder, onProgress)
    const known = new Map(earlier?.files.map(file => [file.source, file]))

    async function look(name: string): Promise<{file: ReadFile; mark: string} | null> {
        const source = path.join(folder, name)
        try {
            const before = await lstat(source)
            if (!before.isFile()) {
                // Such as a link that took its place, and that reading would follow.
                return null
            }
            const mark = markOf(before)
            const last = known.get(source)
            if (last && earlier?.marks.get(name) === mark) {
                return {file: last, mark}
            }
            const content = await hashFile(source)
            const seen = {size: before.size, mtimeMs: before.mtimeMs}
            return markOf(await lstat(source)) === mark ? {file: {source, path: name.normalize('NFC'), content, seen}, mark} : null
        } catch (e) {
            if (errorCode(e) === 'ENOENT' || asUnreadable(e, name, 'file')) {
                return null
            }
            throw e
        }
    }

    let count = 0
    const found = await mapLimited(names, FILES_AT_ONCE, async name => {
        const file = await look(name)
        onProgress({kind: 'read', what: 'older copy', files: ++count, ofFiles: names.length})
        return file
    })
    const read = found.flatMap(each => each ?? [])
    return {
        files: read.map(({file}) => file),
        folders, gone, skipped, listedUnusable,
        unusable: [...listedUnusable, ...names.filter((_, index) => found[index] === null)],
        marks: new Map(names.map((name, index) => [name, found[index]?.mark ?? null])),
    }
}

/** The names, among these on disk, of files that are not as they were when they were read. */
export async function alteredAmong(folder: string, names: readonly string[], {marks}: SourceReading): Promise<readonly string[]> {
    const now = await mapLimited(names, FILES_AT_ONCE, name => markNow(path.join(folder, name)))
    return names.filter((name, index) => {
        const mark = marks.get(name) ?? null
        return mark !== null && now[index] !== mark
    })
}

/**
 * Lists the older copy once more, and tells by name what came, went or changed since the reading. Reads no file. What was found
 * unusable already is not told again.
 */
export async function changedSince(folder: string, reading: SourceReading, onProgress: OnImportProgress): Promise<readonly string[]> {
    const now = await listSource(folder, onProgress)
    const {marks, gone, folders, listedUnusable, unusable} = reading
    const isFolder = new Set(now.folders)
    const altered = await alteredAmong(folder, [...marks.keys()], reading)
    const names = [
        ...gone, ...now.gone, ...altered, ...now.files.filter(name => !marks.has(name)),
        // A new folder is of no account until there is something in it.
        ...folders.filter(name => !isFolder.has(name)), ...difference(listedUnusable, now.listedUnusable),
    ].map(name => name.normalize('NFC'))
    const isTold = new Set(unusable.map(name => name.normalize('NFC')))
    return [...new Set(names)].filter(name => !isTold.has(name)).sort()
}

const linesOf = (files: readonly SourceFile[]): readonly string[] => files.map(({path: name, content: {hash}}) => `${hash} ${name}`)

/** What only one of the two has, counting what is there more than once. */
function difference(some: readonly string[], others: readonly string[]): readonly string[] {
    const count = new Map<string, number>()
    some.forEach(each => count.set(each, (count.get(each) ?? 0) + 1))
    others.forEach(each => count.set(each, (count.get(each) ?? 0) - 1))
    return [...count].filter(([, left]) => left !== 0).map(([each]) => each)
}

/** STALE_PLAN if the older copy has other files than the plan tells of, or a file has other content. Dates do not matter. */
export function requireSameSource({sources, comparison}: Plan, {files, unusable}: SourceReading): void {
    const own = new Set(sources.map(file => file.path))
    // The plan also calls files unusable that were read, but that the library can have no place for.
    const unusableNow = new Set(unusable)
    const planned = (comparison?.unusable ?? []).filter(name => unusableNow.has(name) || !own.has(name))
    const changed = [...difference(linesOf(sources), linesOf(files)).map(line => line.slice(line.indexOf(' ') + 1)),
        ...difference(planned, unusable)]
    if (changed.length > 0) {
        const names = [...new Set(changed)].sort()
        throw new ManagerError('STALE_PLAN', 'The older copy has changed since the plan was made; plan again. Changed: '
            + names.slice(0, 5).map(name => JSON.stringify(name)).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : ''), names)
    }
}
