import {randomUUID} from "node:crypto"
import {FileHandle, link, open, rename, rm, stat, unlink} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"

/** What link() reports where a disk or the system does not allow hard links. */
const NO_HARD_LINK = ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM']

export function errorCode(error: unknown): string | undefined {
    // Not instanceof: under jest, errors from Node belong to another realm.
    return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
}

function moveFailure(from: string, to: string, error: unknown): unknown {
    const code = errorCode(error)
    if (code === 'EEXIST') {
        return new ManagerError('PATH_TAKEN', `${to} already exists`, [to])
    }
    if (code !== undefined && NO_HARD_LINK.includes(code)) {
        return new ManagerError('FOLDER_UNAVAILABLE',
            `Cannot move ${from} to ${to}: hard links are not supported or not permitted there (${code}). `
            + 'The library needs a disk with hard links, such as APFS or ext4; exFAT and FAT have none.',
            [from, to])
    }
    return error
}

/**
 * Renames a file without ever replacing another, which rename() would do silently: links the new name,
 * then removes the old one. Both must be on one disk. A taken target is PATH_TAKEN, so on a disk that
 * ignores case this cannot change only the case of a name.
 */
export async function moveWithoutReplacing(from: string, to: string): Promise<void> {
    try {
        await link(from, to)
    } catch (e) {
        throw moveFailure(from, to, e)
    }
    await unlink(from)
}

/** Which device a file or folder is on. Blocks can be shared, and files linked, only within one. */
export async function deviceOf(file: string): Promise<number> {
    return (await stat(file)).dev
}

async function flush(target: string): Promise<void> {
    const handle = await open(target, 'r')
    try {
        await handle.sync()
    } finally {
        await handle.close()
    }
}

/** Returns once the file's content and mode are on the disk. */
export function flushFile(file: string): Promise<void> {
    return flush(file)
}

/** Returns once the names in the folder are on the disk. */
export function flushFolder(folder: string): Promise<void> {
    return flush(folder)
}

/** A name beside the file that nothing else uses. */
function temporaryName(file: string): string {
    return `${file}.new-${randomUUID()}`
}

/**
 * Replaces the file, or creates it, so that it is always whole: what `write` writes goes to a temporary
 * file, which takes the file's name only when it is on the disk.
 */
export async function replaceFile(file: string, write: (handle: FileHandle) => Promise<void>): Promise<void> {
    const temporary = temporaryName(file)
    await thenCleanUp(async () => {
        const handle = await open(temporary, 'wx')
        await thenCleanUp(async () => {
            await write(handle)
            await handle.sync()
        }, () => handle.close())
        await rename(temporary, file)
        await flushFolder(path.dirname(file))
    }, () => rm(temporary, {force: true}))
}

/** Runs the work and then, however it ended, the cleanup. The first error is the one thrown. */
export async function thenCleanUp(work: () => Promise<void>, cleanUp: () => Promise<void>): Promise<void> {
    try {
        await work()
    } catch (e) {
        // Only the first error is reported: a failing cleanup must not hide what went wrong.
        await cleanUp().catch(() => undefined)
        throw e
    }
    await cleanUp()
}

/**
 * Works through the items, at most `limit` at a time, and returns the results in order. After a failure no
 * further item is started, and the first error is thrown only when the started ones have ended, so that
 * nothing is still writing when the caller cleans up.
 */
export async function mapLimited<T, R>(
    items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length)
    let next = 0
    const failures: unknown[] = []

    async function worker(): Promise<void> {
        while (failures.length === 0 && next < items.length) {
            const index = next++
            try {
                results[index] = await work(items[index])
            } catch (e) {
                failures.push(e)
            }
        }
    }

    await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker))
    if (failures.length > 0) {
        throw failures[0]
    }
    return results
}
