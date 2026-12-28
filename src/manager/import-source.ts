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
import {LibraryPath, Plan, SourceFile} from "@/manager/types"
import {asUnreadable, cannotRead} from "@/manager/unreadable"

export interface SourceReading {
    readonly files: readonly ReadFile[]
    readonly folders: readonly LibraryPath[]
    /** Links, special files, files with names that cannot be stored, and whatever cannot be read or changed while it was read. */
    readonly unusable: readonly string[]
    /** How each file looked when it was read, by its absolute path. */
    readonly marks: ReadonlyMap<string, string>
}

const FILES_AT_ONCE = 8

/** Changes with whatever is done to the file, also if its size and date are kept. */
const markOf = (stats: Stats): string => [identity(stats), stats.size, stats.mtimeMs, stats.ctimeMs].join(':')

/** Refuses what is no folder, cannot be read, or overlaps with the library. Returns its real path. */
export async function requireSource(source: string, layout: Layout): Promise<string> {
    if (!(await statsIfAny(stat, source))?.isDirectory()) {
        throw new ManagerError('FOLDER_UNAVAILABLE', `There is no folder ${source}. If it is on another disk, connect that first`, [source])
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

/**
 * Reads every file. Those that still look just as they did in an `earlier` reading are not read again, so that has to be recent.
 * One that is gone, cannot be read, or changes meanwhile is unusable, as nobody can tell what it holds.
 */
export async function readSource(folder: string, earlier?: SourceReading): Promise<SourceReading> {
    const listing = await listFolder(folder)
    const closedTop = listing.unreadable.find(each => each.path === '.')
    if (closedTop) {
        throw cannotRead([{...closedTop, path: folder}], 'name another folder')
    }
    const {names, unusable} = await namesOf(folder, listing)
    const known = new Map(earlier?.files.map(file => [file.source, file]))

    async function look(name: string): Promise<{file: ReadFile; mark: string} | null> {
        const source = path.join(folder, name)
        try {
            const before = await lstat(source)
            const mark = markOf(before)
            const last = known.get(source)
            if (last && earlier?.marks.get(source) === mark) {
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

    const found = await mapLimited(names, FILES_AT_ONCE, look)
    const read = found.flatMap(each => each ?? [])
    return {
        files: read.map(({file}) => file),
        folders: listing.folders.map(name => name.normalize('NFC')),
        unusable: [...unusable, ...listing.unreadable.map(each => each.path), ...names.filter((_, index) => found[index] === null)],
        marks: new Map(read.map(({file: {source}, mark}) => [source, mark])),
    }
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
