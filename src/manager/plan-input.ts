import {Stats} from "node:fs"
import {lstat, realpath} from "node:fs/promises"
import path from "node:path"
import {isUnreadable} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {identity, mapLimited} from "@/manager/files"
import {DiskFile, FolderListing, FolderScan, listFolder, locate, requireNoneGone, scanListing} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {Layout, statsIfAny} from "@/manager/layout"
import {isUnder} from "@/manager/paths"
import {DraftPlan} from "@/manager/planner"
import {isRecordablePath} from "@/manager/record"
import {followedIn, isOnList, isSkippedFile, isSkippedFolder, metadataOf, nameSkipped, NOTHING_FOLLOWED, SkippedNames} from "@/manager/skipped-files"
import {Ingest, LibraryPath, Plan, SampleId, SampleRecord, Seen, SkippedMetadata} from "@/manager/types"
import {cannotRead, findUnreadable} from "@/manager/unreadable"

const FILES_AT_ONCE = 8

/** A file outside the library that is to be added. */
export interface NewFile {
    /** Its absolute path. */
    readonly source: string
    /** Its path below the folder it is added to. */
    readonly relative: string
    readonly seen: Seen
}

function quoted(names: readonly string[]): string {
    return names.map(name => JSON.stringify(name)).join(', ')
}

/** Each folder a real path lies in, and the path itself, by its identity on disk: names can be spelled in several ways. */
export async function lineage(file: string): Promise<Set<string>> {
    const found = new Set<string>()
    for (let name = file; ; name = path.dirname(name)) {
        found.add(identity(await lstat(name)))
        if (path.dirname(name) === name) {
            return found
        }
    }
}

/** Refuses sources that lie in the library or its data, or that hold them. `reason` comes before their names. */
export async function requireOutside(sources: readonly string[], {folder, data}: Layout, reason: string): Promise<void> {
    const own = [folder, await realpath(data)]
    const ours = new Set(await Promise.all(own.map(async name => identity(await lstat(name)))))
    const around = new Set((await Promise.all(own.map(lineage))).flatMap(names => [...names]))
    const overlapping: string[] = []
    for (const source of sources) {
        const above = await lineage(source)
        if (around.has(identity(await lstat(source))) || [...above].some(name => ours.has(name))) {
            overlapping.push(source)
        }
    }
    if (overlapping.length > 0) {
        throw new ManagerError('BAD_PATH', `${reason}: ${quoted(overlapping)}`, overlapping)
    }
}

/** Refuses if there are some that cannot even be asked about, as they are in a folder that is closed. */
async function statsOfAll(sources: readonly string[]): Promise<readonly (Stats | null)[]> {
    const closed: string[] = []
    const stats = await mapLimited(sources, FILES_AT_ONCE, async source => {
        try {
            return await statsIfAny(lstat, source)
        } catch (e) {
            if (!isUnreadable(e)) {
                throw e
            }
            closed.push(source)
            return null
        }
    })
    requireNone(closed)
    return stats
}

/** Refuses files that cannot be read, by the names that they have for the owner. */
function requireNone(closed: readonly string[]): void {
    if (closed.length > 0) {
        throw cannotRead([...closed].sort().map(name => ({path: name, isTooLong: false})), 'leave it out')
    }
}

export interface NewFiles {
    readonly files: readonly NewFile[]
    /** Paths of closed folders are absolute, as those of the sources. */
    readonly metadata: SkippedMetadata
}

/** Finds the files of an `add`. A folder is added under its own name. Links are never followed. */
export async function findNewFiles(sources: readonly string[], layout: Layout): Promise<NewFiles> {
    const given = sources.map(source => path.resolve(source))
    const stats = await statsOfAll(given)
    const missing = sources.filter((_, index) => stats[index] === null)
    if (missing.length > 0) {
        throw new ManagerError('NOT_FOUND', `There is nothing at ${quoted(missing)}`, missing)
    }

    const unsupported = given.filter((source, index) => !stats[index]?.isFile() && !stats[index]?.isDirectory())
    const usable = given.filter(source => !unsupported.includes(source))
    // A link above a source is fine. The real name also has the letter case that is on the disk.
    const real = await mapLimited(usable, FILES_AT_ONCE, source => realpath(source))
    const isSkippedInside = real.some(source => isUnder(source, layout.folder) && [true, false].some(isFile => isOnList(path.relative(layout.folder, source), isFile)))
    await requireOutside(real, layout, 'Only files outside the library can be added; use record for those in its folder'
        + (isSkippedInside ? ' (record skips files with names that other programs use, unless they are samples already)' : ''))

    const files: NewFile[] = []
    const closed: string[] = []
    const refused: string[] = []
    const skipped: string[] = []
    const closedFolders: string[] = []
    const gone: string[] = []
    for (const source of real) {
        const name = path.basename(source)
        const found = await lstat(source)
        if (found.isFile() && name === '.DS_Store') {
            continue
        }
        if (found.isFile() ? isSkippedFile(name) : isSkippedFolder(name)) {
            refused.push(source)
            continue
        }
        if (!isRecordablePath(name.normalize('NFC'))) {
            unsupported.push(source)
        } else if (found.isFile()) {
            files.push({source, relative: name, seen: {size: found.size, mtimeMs: found.mtimeMs}})
        } else {
            const listing = await listFolder(source, NOTHING_FOLLOWED)
            listing.skipped.files.forEach(child => skipped.push(path.join(source, child)))
            listing.skipped.closedFolders.forEach(child => closedFolders.push(path.join(source, child)))
            listing.unreadable.forEach(({path: child}) => closed.push(path.join(source, child)))
            listing.gone.forEach(child => gone.push(path.join(source, child)))
            listing.unsupported.forEach(child => unsupported.push(path.join(source, child)))
            listing.files.forEach(({name: child, path: relative, size, mtimeMs}) =>
                files.push({source: path.join(source, child), relative: `${name}/${relative}`, seen: {size, mtimeMs}}))
        }
    }
    if (refused.length > 0) {
        throw nameSkipped(refused)
    }
    requireNoneGone(gone)
    if (unsupported.length > 0) {
        throw new ManagerError('UNSUPPORTED_FILE',
            `Links, special files and names that cannot be stored cannot be added: ${quoted(unsupported)}`, unsupported)
    }
    const unread = await findUnreadable('/', files.map(({source}) => source))
    requireNone([...closed, ...unread.map(each => each.path)])
    return {files, metadata: metadataOf({files: skipped, closedFolders})}
}

/** The sample folder as a `record` needs to know it. `records` are those that belong on this machine. */
export interface FolderView {
    readonly scan: FolderScan
    /** The file on disk for a path of the scan's edited and unknown files. */
    readonly fileAt: (path: LibraryPath) => DiskFile
    /** Paths of files changed so recently that something may still be writing them. */
    readonly settling: ReadonlySet<LibraryPath>
    readonly skipped: SkippedNames
    /** Names on disk of what was gone when it was looked at, so that new files can have been passed over. */
    readonly gone: readonly string[]
}

/** Paths that name the same file in a scan and in the listing it was made from. */
function filesByPath(listing: FolderListing, state: FolderState): Map<LibraryPath, DiskFile> {
    return new Map([...listing.files.map(file => [file.path, file] as const), ...locate(listing.files, state.entries.keys())])
}

export async function viewFolder(folder: string, state: FolderState, records: ReadonlyMap<SampleId, SampleRecord>, now: Date,
    settleMs: number): Promise<FolderView> {
    const listing = await listFolder(folder, followedIn(state.entries, records))
    const scan = await scanListing(folder, listing, state)
    const files = filesByPath(listing, state)
    const fileAt = (name: LibraryPath): DiskFile => {
        const file = files.get(name)
        if (!file) {
            throw new ManagerError('NOT_FOUND', `There is no file at ${JSON.stringify(name)}`, [name])
        }
        return file
    }
    const isSettling = (name: LibraryPath): boolean => {
        const age = now.getTime() - fileAt(name).mtimeMs
        // A little ahead can be a clock that differs; further ahead is only an odd date.
        return age < settleMs && age >= -settleMs
    }
    const settling = new Set([...scan.edited.map(edit => edit.path), ...scan.unknown].filter(isSettling))
    return {scan, fileAt, settling, skipped: listing.skipped, gone: listing.gone}
}

/** Refuses a record of these paths, or of everything, if files that it is about can have been passed over. */
export function requireAllSeen(paths: readonly LibraryPath[] | undefined, {gone}: FolderView): void {
    requireNoneGone(paths === undefined ? gone : gone.filter(name => paths.some(wanted => isUnder(name, wanted) || isUnder(wanted, name))))
}

/** A plan that has yet to tell what it does to the folder of this machine. */
export type SeenPlan = Omit<Plan, 'here' | 'toFetch'>

/** Notes how each source looked, for apply to compare. */
export function withSeen(plan: DraftPlan, seenAt: ReadonlyMap<string, Seen>): SeenPlan {
    return {
        ...plan, ingests: plan.ingests.map((ingest): Ingest => {
            const seen = seenAt.get(ingest.source)
            if (!seen) {
                throw new ManagerError('NOT_FOUND', `Nothing is known about the source ${ingest.source}`, [ingest.source])
            }
            return {...ingest, seen: {size: seen.size, mtimeMs: seen.mtimeMs}}
        }),
    }
}

/** Refuses if a source is not as it was planned, or cannot be read any more. */
export async function requireUnchanged(ingests: readonly Ingest[]): Promise<void> {
    const stats = await statsOfAll(ingests.map(({source}) => source))
    requireNone((await findUnreadable('/', ingests.map(({source}) => source))).map(each => each.path))
    const same = ingests.map(({seen}, index) => {
        const found = stats[index]
        // A plan can come from outside as JSON, without what the type promises.
        return seen !== undefined && found !== null && found.isFile()
            && found.size === seen.size && found.mtimeMs === seen.mtimeMs
    })
    const changed = ingests.filter((_, index) => !same[index]).map(({source}) => source)
    if (changed.length > 0) {
        throw new ManagerError('STALE_PLAN',
            `These files have changed since the plan was made; plan again: ${quoted(changed)}`, changed)
    }
}
