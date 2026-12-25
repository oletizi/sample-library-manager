import {randomUUID} from "node:crypto"
import {Stats} from "node:fs"
import {chmod, lstat, mkdir, readdir, realpath, rename, rm, stat} from "node:fs/promises"
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {cloneContents} from "@/manager/clone-contents"
import {ManagerError} from "@/manager/errors"
import {FileCloner, removeCopies} from "@/manager/file-cloner"
import {errorCode, flushFile, flushFolder, mapLimited, moveWithoutReplacing} from "@/manager/files"
import {Layout, statsIfAny} from "@/manager/layout"
import {lineage} from "@/manager/plan-input"
import {CommandRunner} from "@/manager/process"
import {ContentHash, LibraryPath, SampleRecord} from "@/manager/types"

export interface RestoreDeps {
    readonly layout: Layout
    readonly store: BlobStore
    /** Copies from any disk to any other. */
    readonly cloner: FileCloner
    readonly runner: CommandRunner
}

const FILES_AT_ONCE = 8
/** What rename() says when something has appeared at the target that it cannot replace. */
const TARGET_TAKEN = ['ENOTEMPTY', 'EEXIST', 'ENOTDIR']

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

/** Makes the files of the records in a new folder, and returns once all of it is on the disk. */
async function build(records: readonly SampleRecord[], into: string, work: string,
    {layout, store, cloner}: RestoreDeps): Promise<void> {
    await mkdir(work)
    // Shared blocks were flushed when they were stored.
    const isShared = cloner.sharesBlocks && (await stat(work)).dev === (await stat(layout.data)).dev
    const copies = records.map((record, index) => ({record, hash: record.content.hash, to: path.join(work, `${index}`)}))
    await cloneContents(cloner, store, copies, path.join(work, 'cloning'))
    const folders = new Set([into])
    await mapLimited(copies, FILES_AT_ONCE, async ({record, to}) => {
        const file = path.join(into, record.path)
        await chmod(to, 0o644)
        if (!isShared) {
            await flushFile(to)
        }
        await mkdir(path.dirname(file), {recursive: true})
        // Never rename(): a disk may treat as one two names that the journal keeps apart.
        await moveWithoutReplacing(to, file)
        for (let dir = path.dirname(file); dir !== into; dir = path.dirname(dir)) {
            folders.add(dir)
        }
    })
    await mapLimited([...folders], FILES_AT_ONCE, flushFolder)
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
        await rm(work, {recursive: true})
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
