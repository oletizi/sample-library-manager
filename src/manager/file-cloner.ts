import {randomBytes, randomUUID} from "node:crypto"
import {lstat, mkdir, mkdtemp, readdir, rm, statfs, writeFile} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushPath, mapLimited, moveWithoutReplacing, thenCleanUp} from "@/manager/files"
import {statsIfAny} from "@/manager/layout"
import {FILES_PER_FOLDER} from "@/manager/numbered-files"
import {pathKey} from "@/manager/paths"
import {CommandRunner} from "@/manager/process"

export interface FileCloner {
    readonly sharesBlocks: boolean

    /**
     * Copies each file, creating parent folders and never overwriting (PATH_TAKEN). Each target appears
     * complete or not at all, but a failure can leave some targets made and others not. Copies are made in
     * stagingDir, which must be on the same disk as the targets, and are not flushed. Modes are those cp
     * gives, so the copy of a read-only file is read-only.
     */
    clone(pairs: readonly {from: string; to: string}[], stagingDir: string): Promise<void>
}

interface Pair {
    readonly from: string
    readonly to: string
}

interface Batch {
    readonly pairs: Pair[]
    bytes: number
}

const BATCH_ARGUMENT_BYTES = 200 * 1024
const BATCHES_AT_ONCE = 4
const FILES_AT_ONCE = 8

const PROBE_BYTES = 64 * 1024 * 1024
const PROBE_SHARED_LIMIT = 16 * 1024 * 1024
const PROBE_TRIALS = 7
const PROBE_SHARED_NEEDED = 2
/** How often a probe starts again when its files are swept away under it. */
const PROBE_ATTEMPTS = 20

function copyCommand(sharesBlocks: boolean): {command: string; flags: readonly string[]} {
    if (process.platform === 'darwin') {
        // Absolute, so that another cp on the PATH is never picked up.
        return {command: '/bin/cp', flags: sharesBlocks ? ['-c'] : []}
    }
    if (process.platform === 'linux') {
        return {command: 'cp', flags: sharesBlocks ? ['--reflink=always'] : []}
    }
    throw new ManagerError('NO_BLOCK_SHARING', `Copying files is implemented for macOS and Linux, not ${process.platform}`)
}

/** Groups pairs so that no batch is too long for one command or holds two copies with one name. */
function toBatches(pairs: readonly Pair[]): readonly Batch[] {
    const batches: Batch[] = []
    const nextFor = new Map<string, number>()
    let firstOpen = 0
    for (const {from, to} of pairs) {
        const pair = {from: path.resolve(from), to: path.resolve(to)}
        // Names that a disk may treat as one. Calling too many equal only costs another batch.
        const key = pathKey(path.basename(pair.from))
        const bytes = Buffer.byteLength(pair.from) + 1
        let index = Math.max(firstOpen, nextFor.get(key) ?? 0)
        while (index < batches.length
        && (batches[index].pairs.length >= FILES_PER_FOLDER || batches[index].bytes + bytes > BATCH_ARGUMENT_BYTES)) {
            index++
        }
        if (index === batches.length) {
            batches.push({pairs: [], bytes: 0})
        }
        batches[index].pairs.push(pair)
        batches[index].bytes += bytes
        nextFor.set(key, index + 1)
        while (firstOpen < batches.length && batches[firstOpen].pairs.length >= FILES_PER_FOLDER) {
            firstOpen++
        }
    }
    return batches
}

/**
 * `cp -c` also copies the flag that locks a file in the Finder, and a locked copy can be neither moved
 * nor removed. Only our own copies are unlocked.
 */
async function unlock(runner: CommandRunner, folder: string): Promise<void> {
    await runner.run('/usr/bin/chflags', ['-R', 'nouchg,nouappnd', folder])
}

/** Removes a folder that holds only copies made here, which an interruption may have left locked. */
export async function removeCopies(runner: CommandRunner, folder: string): Promise<void> {
    const remove = (): Promise<void> => rm(folder, {recursive: true, force: true})
    try {
        await remove()
    } catch (e) {
        if (process.platform !== 'darwin' || errorCode(e) !== 'EPERM') {
            throw e
        }
        await unlock(runner, folder)
        await remove()
    }
}

/** Removes what an interrupted operation left in staging. Nobody else uses it while the lock is held, but a check. */
export async function sweepStaging(runner: CommandRunner, staging: string): Promise<void> {
    let names: string[]
    try {
        names = await readdir(staging)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return
        }
        throw e
    }
    for (const name of names) {
        await removeCopies(runner, path.join(staging, name))
    }
}

export function createCloner(runner: CommandRunner, sharesBlocks: boolean): FileCloner {
    const {command, flags} = copyCommand(sharesBlocks)
    const copiesLocks = sharesBlocks && process.platform === 'darwin'

    async function copyBatch(batch: Batch, folder: string, madeFolders: Set<string>): Promise<void> {
        await mkdir(folder)
        await runner.run(command, [...flags, '--', ...batch.pairs.map(pair => pair.from), folder])
        if (copiesLocks) {
            await unlock(runner, folder)
        }
        const made = (await readdir(folder)).length
        if (made !== batch.pairs.length) {
            // Two sources whose names this disk treats as one: cp kept only one of them.
            throw new ManagerError('COMMAND_FAILED',
                `${command} made ${made} files from ${batch.pairs.length} sources in ${folder}`,
                batch.pairs.map(pair => pair.from))
        }
        for (const {from, to} of batch.pairs) {
            const parent = path.dirname(to)
            if (!madeFolders.has(parent)) {
                await mkdir(parent, {recursive: true})
                madeFolders.add(parent)
            }
            await moveWithoutReplacing(path.join(folder, path.basename(from)), to)
        }
    }

    async function clone(pairs: readonly Pair[], stagingDir: string): Promise<void> {
        if (pairs.length === 0) {
            return
        }
        await mkdir(stagingDir, {recursive: true})
        const work = await mkdtemp(path.join(path.resolve(stagingDir), 'clone-'))
        const madeFolders = new Set<string>()
        const numbered = toBatches(pairs).map((batch, number) => ({batch, folder: path.join(work, `${number}`)}))
        const remove = () => rm(work, {recursive: true, force: true})
        await thenCleanUp(
            async () => {
                await mapLimited(numbered, BATCHES_AT_ONCE,
                    ({batch, folder}) => copyBatch(batch, folder, madeFolders))
            },
            // A cp that failed part of the way may have left locked copies.
            copiesLocks ? () => thenCleanUp(() => unlock(runner, work), remove) : remove)
    }

    return {sharesBlocks, clone}
}

/**
 * For sources that may be on any disk. Blocks can be shared only within one, so files on another disk than
 * the copies are copied in full. Which way a file goes is decided by where it is, never by a failure.
 */
export function createSourceCloner({within, across, deviceOf}: {
    within: FileCloner; across: FileCloner; deviceOf: (file: string) => Promise<number>
}): FileCloner {
    async function clone(pairs: readonly Pair[], stagingDir: string): Promise<void> {
        await mkdir(stagingDir, {recursive: true})
        const here = await deviceOf(stagingDir)
        const devices = await mapLimited(pairs, FILES_AT_ONCE, ({from}) => deviceOf(from))
        await within.clone(pairs.filter((_, index) => devices[index] === here), stagingDir)
        await across.clone(pairs.filter((_, index) => devices[index] !== here), stagingDir)
    }

    return {sharesBlocks: within.sharesBlocks, clone}
}

/** How much room is left on the disk holding a folder. */
export type FreeBytes = (dir: string) => Promise<number>

export const freeBytesOf: FreeBytes = async dir => {
    const {bavail, bsize} = await statfs(dir)
    return bavail * bsize
}

/** Whether any of the files is not there any more. */
async function anyGone(files: readonly string[]): Promise<boolean> {
    const found = await mapLimited(files, FILES_AT_ONCE, file => statsIfAny(lstat, file))
    return found.includes(null)
}

/** One probe. Its files are named after `prefix`, and those it has made are noted in `made`. */
interface Probe {
    readonly runner: CommandRunner
    readonly prefix: string
    readonly made: string[]
}

async function reflinks({runner, prefix, made}: Probe): Promise<boolean> {
    const source = `${prefix}-source`
    await writeFile(source, randomBytes(64 * 1024))
    made.push(source)
    const {command, flags} = copyCommand(true)
    try {
        await runner.run(command, [...flags, '--', source, `${prefix}-copy`])
        return true
    } catch (e) {
        // A copy of a file that has been removed fails as well, and says nothing about the disk.
        if (e instanceof ManagerError && e.code === 'COMMAND_FAILED' && !await anyGone(made)) {
            return false
        }
        throw e
    }
}

/**
 * Says yes as soon as two measurements show sharing, and no only after seven without two: other programs
 * take and free space too, so that a single measurement can be wrong.
 */
export async function measureSharing(isShared: () => Promise<boolean>): Promise<boolean> {
    let shared = 0
    for (let trial = 0; trial < PROBE_TRIALS; trial++) {
        if (await isShared() && ++shared === PROBE_SHARED_NEEDED) {
            return true
        }
    }
    return false
}

/** `cp -c` on macOS copies in full where it cannot share, without saying so: measure what a copy takes. */
async function copiesTakeNoSpace({runner, prefix, made}: Probe, freeBytes: FreeBytes): Promise<boolean> {
    const source = `${prefix}-source`
    await writeFile(source, randomBytes(PROBE_BYTES))
    await flushPath(source)
    made.push(source)
    const {command, flags} = copyCommand(true)
    // The copies stay until the end: space freed late by a removed one would hide what the next one takes.
    return measureSharing(async () => {
        const copy = `${prefix}-copy-${made.length}`
        const before = await freeBytes(path.dirname(prefix))
        await runner.run(command, [...flags, '--', source, copy])
        made.push(copy)
        await flushPath(copy)
        const taken = before - await freeBytes(path.dirname(prefix))
        // A removed file gives its space back, which would look like sharing.
        if (await anyGone(made)) {
            throw new ManagerError('COMMAND_FAILED', `The files that measure block sharing were removed: ${prefix}`)
        }
        return taken < PROBE_SHARED_LIMIT
    })
}

/** Removes a probe's files one by one, also one that a failed copy left half made. */
async function removeProbe(prefix: string): Promise<void> {
    const dir = path.dirname(prefix)
    const names = (await readdir(dir)).filter(name => name.startsWith(path.basename(prefix)))
    await mapLimited(names, FILES_AT_ONCE, name => rm(path.join(dir, name), {force: true}))
}

/**
 * Whether copies made on the disk holding `dir` share their blocks. Leaves `dir` as it found it. Its files
 * lie directly in `dir`, so that another process can sweep them away one by one without being disturbed;
 * the measurement then starts again.
 */
export async function probeBlockSharing(
    runner: CommandRunner, dir: string, freeBytes: FreeBytes = freeBytesOf): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
        const probe: Probe = {runner, prefix: path.join(path.resolve(dir), `probe-${randomUUID()}`), made: []}
        try {
            return process.platform === 'darwin'
                ? await copiesTakeNoSpace(probe, freeBytes)
                : await reflinks(probe)
        } catch (e) {
            const isSwept = errorCode(e) === 'ENOENT' || await anyGone(probe.made)
            if (!isSwept || attempt === PROBE_ATTEMPTS) {
                throw e
            }
        } finally {
            await removeProbe(probe.prefix)
        }
    }
}
