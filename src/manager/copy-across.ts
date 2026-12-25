/**
 * Writing files to a disk that is not the library's, where nothing can be shared, there may be no hard links,
 * names may count as one that the library keeps apart, and macOS may make files of its own.
 */
import {constants} from "node:fs"
import {chmod, copyFile, lstat, mkdir, rm, stat, utimes} from "node:fs/promises"
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushPath, mapLimited} from "@/manager/files"
import {SampleRecord} from "@/manager/types"

const FILES_AT_ONCE = 8
/** What chmod says on a disk that has no file modes. */
const NO_MODES = ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM']
/** On some disks macOS keeps the attributes of a file or folder `x` in a file `._x` beside it, which it makes. */
const COMPANION = '._'
/**
 * The n-th file written is marked with the modification time n steps after this long past moment, which no
 * file that macOS makes has. The step is the coarsest in which a file system keeps times, that of FAT.
 */
const MARK_START = Date.UTC(1990, 0, 1)
const MARK_STEP = 2000

/** Makes a restored file writable. */
export async function makeWritable(file: string): Promise<void> {
    try {
        await chmod(file, 0o644)
    } catch (e) {
        if (!NO_MODES.includes(errorCode(e) ?? '')) {
            throw e
        }
    }
}

/** The folders that the records' files are in, below `into` and with it, the outer ones first. */
export function foldersOf(records: readonly SampleRecord[], into: string): string[] {
    const found = new Set([into])
    for (const record of records) {
        for (let dir = path.dirname(path.join(into, record.path)); dir !== into; dir = path.dirname(dir)) {
            found.add(dir)
        }
    }
    return [...found].sort((a, b) => a.split(path.sep).length - b.split(path.sep).length)
}

/** Makes all folders before any file, so that a file in the way of one can only be macOS's own. */
async function makeFolders(records: readonly SampleRecord[], into: string): Promise<void> {
    for (const dir of foldersOf(records, into).slice(1)) {
        try {
            await mkdir(dir)
        } catch (e) {
            if (errorCode(e) !== 'EEXIST') {
                throw e
            }
            // A folder is there if the disk takes two folders' names for one, and they share it.
            if (!(await lstat(dir)).isDirectory()) {
                await rm(dir)
                await mkdir(dir)
            }
        }
    }
}

/** How often the file's name starts with `._`: `._x` is made for `x`, and `._._x` for `._x`. */
function companionDepth({path: name}: SampleRecord): number {
    let rest = path.basename(name)
    let depth = 0
    while (rest.startsWith(COMPANION)) {
        rest = rest.slice(COMPANION.length)
        depth++
    }
    return depth
}

function taken(into: string, names: readonly string[]): ManagerError {
    return new ManagerError('PATH_TAKEN', `The disk of ${into} takes ${names.map(name => JSON.stringify(name))
        .join(' and ')} for the name of one file, so it cannot hold these samples`, names)
}

/**
 * Copies each record's file in full from the store to its place below `into`, and flushes it.
 *
 * A file in the way of a sample named `._x` may be one macOS made, which the sample replaces, or another
 * sample whose name the disk takes for the same, which must not be lost. Names cannot tell, as disks differ
 * in what they take for one, nor can file numbers, which some make up. So where there are such samples,
 * every file written gets its own modification time, by which it is known again, until all are written.
 */
export async function copyAcross(records: readonly SampleRecord[], into: string, store: BlobStore): Promise<void> {
    const plain = records.filter(record => companionDepth(record) === 0)
    const companions = records.filter(record => companionDepth(record) > 0)
        .sort((a, b) => companionDepth(a) - companionDepth(b))
    const isMarking = companions.length > 0
    /** The files written, in the order of their marks. */
    const marked: SampleRecord[] = []

    /** The sample whose file this is, if this restore wrote it. */
    async function writtenAs(file: string): Promise<SampleRecord | undefined> {
        return marked[((await stat(file)).mtimeMs - MARK_START) / MARK_STEP]
    }

    async function mark(file: string, record: SampleRecord): Promise<void> {
        const time = MARK_START + (marked.push(record) - 1) * MARK_STEP
        await utimes(file, new Date(time), new Date(time))
        if ((await stat(file)).mtimeMs !== time) {
            throw new ManagerError('FOLDER_UNAVAILABLE', `The disk of ${into} does not keep the times of files, `
                + 'which restoring samples with names starting with "._" needs', [into])
        }
    }

    async function copy(record: SampleRecord): Promise<void> {
        const {path: name, content} = record
        const file = path.join(into, name)
        const from = store.pathOf(content.hash)
        try {
            await copyFile(from, file, constants.COPYFILE_EXCL)
        } catch (e) {
            if (errorCode(e) !== 'EEXIST') {
                throw e
            }
            if (companionDepth(record) === 0) {
                throw taken(into, [name])
            }
            const other = await writtenAs(file)
            if (other) {
                throw taken(into, [other.path, name])
            }
            await copyFile(from, file)
        }
        await makeWritable(file)
        await (isMarking ? mark(file, record) : flushPath(file))
    }

    await makeFolders(records, into)
    await mapLimited(plain, FILES_AT_ONCE, copy)
    // One at a time: each must be marked before the next can find it in its way.
    await mapLimited(companions, 1, copy)
    if (isMarking) {
        const now = new Date()
        await mapLimited(records, FILES_AT_ONCE, async record => {
            const file = path.join(into, record.path)
            await utimes(file, now, now)
            await flushPath(file)
        })
    }
}
