import {randomBytes} from "node:crypto"
import {mkdir, mkdtemp, readdir, rm, statfs, writeFile} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushFile, mapLimited, moveWithoutReplacing, thenCleanUp} from "@/manager/files"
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

const BATCH_FILES = 1000
const BATCH_ARGUMENT_BYTES = 200 * 1024
const BATCHES_AT_ONCE = 4
const FILES_AT_ONCE = 8

const PROBE_BYTES = 64 * 1024 * 1024
const PROBE_SHARED_LIMIT = 16 * 1024 * 1024
const PROBE_TRIALS = 3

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

/**
 * Names that a disk may treat as one. It errs towards calling names equal, which only costs another batch.
 * APFS folds more than lower case does: "straße" and "STRASSE" are one name there.
 */
function nameKey(file: string): string {
    return path.basename(file).normalize('NFD').toLowerCase().toUpperCase().toLowerCase()
}

/** Groups pairs so that no batch is too long for one command or holds two copies with one name. */
function toBatches(pairs: readonly Pair[]): readonly Batch[] {
    const batches: Batch[] = []
    const nextFor = new Map<string, number>()
    let firstOpen = 0
    for (const {from, to} of pairs) {
        const pair = {from: path.resolve(from), to: path.resolve(to)}
        const key = nameKey(pair.from)
        const bytes = Buffer.byteLength(pair.from) + 1
        let index = Math.max(firstOpen, nextFor.get(key) ?? 0)
        while (index < batches.length
        && (batches[index].pairs.length >= BATCH_FILES || batches[index].bytes + bytes > BATCH_ARGUMENT_BYTES)) {
            index++
        }
        if (index === batches.length) {
            batches.push({pairs: [], bytes: 0})
        }
        batches[index].pairs.push(pair)
        batches[index].bytes += bytes
        nextFor.set(key, index + 1)
        while (firstOpen < batches.length && batches[firstOpen].pairs.length >= BATCH_FILES) {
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

async function freeBytes(dir: string): Promise<number> {
    const {bavail, bsize} = await statfs(dir)
    return bavail * bsize
}

async function reflinks(runner: CommandRunner, dir: string): Promise<boolean> {
    const source = path.join(dir, 'source')
    await writeFile(source, randomBytes(64 * 1024))
    const {command, flags} = copyCommand(true)
    try {
        await runner.run(command, [...flags, '--', source, path.join(dir, 'copy')])
        return true
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'COMMAND_FAILED') {
            return false
        }
        throw e
    }
}

/** `cp -c` on macOS copies in full where it cannot share, without saying so: measure what a copy takes. */
async function copiesTakeNoSpace(runner: CommandRunner, dir: string): Promise<boolean> {
    const source = path.join(dir, 'source')
    await writeFile(source, randomBytes(PROBE_BYTES))
    await flushFile(source)
    const {command, flags} = copyCommand(true)
    let shared = 0
    // The copies stay until the end: space freed late by a removed one would hide what the next one takes.
    for (let trial = 0; trial < PROBE_TRIALS; trial++) {
        const copy = path.join(dir, `copy-${trial}`)
        const before = await freeBytes(dir)
        await runner.run(command, [...flags, '--', source, copy])
        await flushFile(copy)
        if (before - await freeBytes(dir) < PROBE_SHARED_LIMIT) {
            shared++
        }
    }
    return shared * 2 > PROBE_TRIALS
}

/** Whether copies made on the disk holding `dir` share their blocks. Leaves `dir` as it found it. */
export async function probeBlockSharing(runner: CommandRunner, dir: string): Promise<boolean> {
    const work = await mkdtemp(path.join(path.resolve(dir), 'probe-'))
    try {
        return process.platform === 'darwin'
            ? await copiesTakeNoSpace(runner, work)
            : await reflinks(runner, work)
    } finally {
        await rm(work, {recursive: true, force: true})
    }
}
