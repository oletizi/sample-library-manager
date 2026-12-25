import {randomUUID} from "node:crypto"
import {constants, Stats} from "node:fs"
import {chmod, copyFile, lstat, mkdir, readdir, realpath, rename, rm, stat} from "node:fs/promises"
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {cloneContents} from "@/manager/clone-contents"
import {ManagerError} from "@/manager/errors"
import {FileCloner, removeCopies} from "@/manager/file-cloner"
import {errorCode, flushFile, flushFolder, mapLimited, moveWithoutReplacing} from "@/manager/files"
import {Layout, statsIfAny} from "@/manager/layout"
import {pathKey} from "@/manager/paths"
import {lineage} from "@/manager/plan-input"
import {CommandRunner} from "@/manager/process"
import {ContentHash, LibraryPath, SampleRecord} from "@/manager/types"

export interface RestoreDeps {
    readonly layout: Layout
    readonly store: BlobStore
    /** Copies within the library's disk. Never used for a target on another. */
    readonly cloner: FileCloner
    readonly runner: CommandRunner
    /** Tells which device a file or folder is on. */
    readonly deviceOf: (file: string) => Promise<number>
}

const FILES_AT_ONCE = 8
/** What rename() says when something has appeared at the target that it cannot replace. */
const TARGET_TAKEN = ['ENOTEMPTY', 'EEXIST', 'ENOTDIR']
/** What chmod says on a disk that has no file modes. */
const NO_MODES = ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM']

function alreadyExists(target: string): ManagerError {
    return new ManagerError('ALREADY_EXISTS', `Can only restore to a new or empty folder, not ${target}`, [target])
}

const identity = ({dev, ino}: Stats): string => `${dev}:${ino}`

/** Refuses a target that cannot be restored to, and returns it below the real path of its parent. */
async function requireTarget(to: string, {folder, data}: Layout): Promise<string> {
    const wanted = path.resolve(to)
    const above = path.dirname(wanted)
    if (!(await statsIfAny(stat, above))?.isDirectory()) {
        throw new ManagerError('NOT_FOUND', `There is no folder ${above} to restore into`, [above])
    }
    const parent = await realpath(above)
    const target = path.join(parent, path.basename(wanted))
    const found = await statsIfAny(lstat, target)
    // By identity on disk, since a name can be spelled in several ways.
    const ours = new Set(await Promise.all([folder, await realpath(data)].map(async name => identity(await lstat(name)))))
    const holders = [...await lineage(parent), ...found ? [identity(found)] : []]
    if (holders.some(name => ours.has(name))) {
        throw new ManagerError('BAD_PATH', `Cannot restore into the library or its data: ${target}`, [target])
    }
    if (found && (!found.isDirectory() || (await readdir(target)).length > 0)) {
        throw alreadyExists(target)
    }
    return target
}

/** Gives the finished folder the target's name, which only an empty folder can still have. */
async function take(partial: string, target: string): Promise<void> {
    try {
        await rename(partial, target)
    } catch (e) {
        throw TARGET_TAKEN.includes(errorCode(e) ?? '') ? alreadyExists(target) : e
    }
}

/** Reads every content the records need, and refuses if one is not sound. */
async function requireSound(records: readonly SampleRecord[], store: BlobStore): Promise<void> {
    const hashes = [...new Set(records.map(record => record.content.hash))]
    const sound = await mapLimited(hashes, FILES_AT_ONCE, hash => store.verify(hash))
    const bad = new Set<ContentHash>(hashes.filter((_, index) => !sound[index]))
    const lacking: LibraryPath[] = records.filter(record => bad.has(record.content.hash))
        .map(record => record.path).sort()
    if (lacking.length > 0) {
        throw new ManagerError('MISSING_CONTENT', `Nothing was restored: the audio of ${lacking.length} samples is `
            + `missing or damaged, such as ${JSON.stringify(lacking[0])}`, lacking)
    }
}

/** Makes a restored file writable. */
async function makeWritable(file: string): Promise<void> {
    try {
        await chmod(file, 0o644)
    } catch (e) {
        if (!NO_MODES.includes(errorCode(e) ?? '')) {
            throw e
        }
    }
}

/**
 * For a target on the library's disk: the files are cloned under numbers, so that one command can make many,
 * and then linked to their paths.
 */
async function cloneHere(records: readonly SampleRecord[], into: string, work: string,
    {store, cloner}: RestoreDeps): Promise<void> {
    await mkdir(work)
    const copies = records.map((record, index) => ({record, hash: record.content.hash, to: path.join(work, `${index}`)}))
    await cloneContents(cloner, store, copies, path.join(work, 'cloning'))
    await mapLimited(copies, FILES_AT_ONCE, async ({record, to}) => {
        const file = path.join(into, record.path)
        await makeWritable(to)
        // A clone that shares its blocks is on the disk as the stored file is.
        if (!cloner.sharesBlocks) {
            await flushFile(to)
        }
        await mkdir(path.dirname(file), {recursive: true})
        // Never rename(): a disk may treat as one two names that the journal keeps apart.
        await moveWithoutReplacing(to, file)
    })
}

/** On some disks macOS keeps the attributes of a file `x` in a file `._x` beside it, which it makes itself. */
const COMPANION = '._'

/**
 * For a target on another disk, where nothing can be shared and there may be no hard links: each file is
 * copied in full from the store to its place. Samples named like companions come last, and one that is named
 * as the companion of another sample replaces the file macOS may have made there.
 */
async function copyAcross(records: readonly SampleRecord[], into: string, {store}: RestoreDeps): Promise<void> {
    const paths = new Set(records.map(record => pathKey(record.path)))
    const isCompanionName = ({path: name}: SampleRecord): boolean => path.basename(name).startsWith(COMPANION)
    const hasMain = ({path: name}: SampleRecord): boolean =>
        paths.has(pathKey(path.posix.join(path.posix.dirname(name), path.basename(name).slice(COMPANION.length))))
    const copy = async (record: SampleRecord): Promise<void> => {
        const {path: name, content} = record
        const file = path.join(into, name)
        await mkdir(path.dirname(file), {recursive: true})
        const flags = isCompanionName(record) && hasMain(record) ? 0 : constants.COPYFILE_EXCL
        try {
            await copyFile(store.pathOf(content.hash), file, flags)
        } catch (e) {
            if (errorCode(e) !== 'EEXIST') {
                throw e
            }
            throw new ManagerError('PATH_TAKEN', `The disk of ${into} takes ${JSON.stringify(name)} for the name `
                + 'of another file that is there already', [name])
        }
        await makeWritable(file)
        await flushFile(file)
    }
    await mapLimited(records.filter(record => !isCompanionName(record)), FILES_AT_ONCE, copy)
    await mapLimited(records.filter(isCompanionName), FILES_AT_ONCE, copy)
}

/** The folders that the records' files are in, below `into` and with it. */
function foldersOf(records: readonly SampleRecord[], into: string): string[] {
    const found = new Set([into])
    for (const record of records) {
        for (let dir = path.dirname(path.join(into, record.path)); dir !== into; dir = path.dirname(dir)) {
            found.add(dir)
        }
    }
    return [...found]
}

/** Makes the files of the records in a new folder, and returns once all of it is on the disk. */
async function build(records: readonly SampleRecord[], into: string, work: string, deps: RestoreDeps): Promise<void> {
    if (await deps.deviceOf(into) === await deps.deviceOf(deps.layout.data)) {
        await cloneHere(records, into, work, deps)
    } else {
        await copyAcross(records, into, deps)
    }
    await mapLimited(foldersOf(records, into), FILES_AT_ONCE, flushFolder)
}

/**
 * Writes the records' files to a folder outside the library. The folder is built beside the target and takes
 * its name only when it is complete. Takes no lock and changes nothing in the library.
 */
export async function restoreRecords(
    records: readonly SampleRecord[], to: string, deps: RestoreDeps): Promise<{written: number}> {
    const target = await requireTarget(to, deps.layout)
    await requireSound(records, deps.store)

    const partial = `${target}.partial-${randomUUID()}`
    const work = `${partial}-work`
    await mkdir(partial)
    try {
        await build(records, partial, work, deps)
        await rm(work, {recursive: true, force: true})
        await take(partial, target)
    } catch (e) {
        // Only the first error is reported: a failing cleanup must not hide what went wrong.
        await removeCopies(deps.runner, work).catch(() => undefined)
        await removeCopies(deps.runner, partial).catch(() => undefined)
        throw e
    }
    await flushFolder(path.dirname(target))
    return {written: records.length}
}
