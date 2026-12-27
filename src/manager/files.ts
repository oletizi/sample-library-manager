import {randomUUID} from "node:crypto"
import {Stats} from "node:fs"
import {FileHandle, link, open, rename, rm, stat, unlink} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"

/** What link() reports where a disk has no hard links. Linux says EPERM then, as it does for much else. */
const NO_HARD_LINK = ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']
/** What is reported about a file that is locked or in use, or a folder that is read-only. */
const DENIED = ['EPERM', 'EACCES', 'EBUSY', 'EROFS']
/** The start of the names of files that only try something out. */
export const PROBE_PREFIX = 'probe-'

export function errorCode(error: unknown): string | undefined {
    // Not instanceof: under jest, errors from Node belong to another realm.
    return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
}

/** Whether the error says that this file or folder may not be changed now, though others may. */
export function isDenied(error: unknown): boolean {
    return DENIED.includes(errorCode(error) ?? '')
}

/** Tries out whether a new file in the folder can get a second name. */
async function hasHardLinks(dir: string): Promise<boolean> {
    const probe = path.join(dir, `${PROBE_PREFIX}${randomUUID()}`)
    const second = `${probe}-2`
    await (await open(probe, 'wx')).close()
    try {
        await link(probe, second)
        await unlink(second)
        return true
    } catch (e) {
        return errorCode(e) !== 'EPERM'
    } finally {
        await unlink(probe)
    }
}

async function moveFailure(from: string, to: string, error: unknown): Promise<unknown> {
    const code = errorCode(error)
    if (code === 'EEXIST') {
        return new ManagerError('PATH_TAKEN', `${to} already exists`, [to])
    }
    if (NO_HARD_LINK.includes(code ?? '') || (code === 'EPERM' && !await hasHardLinks(path.dirname(from)))) {
        return new ManagerError('FOLDER_UNAVAILABLE', `Cannot move ${from} to ${to}: that disk has no hard links `
            + `(${code}). The library needs a disk that has them, such as APFS or ext4; exFAT and FAT do not.`,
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
        throw await moveFailure(from, to, e)
    }
    await unlink(from)
}

/** Which device a file or folder is on. Blocks can be shared, and files linked, only within one. */
export async function deviceOf(file: string): Promise<number> {
    return (await stat(file)).dev
}

/** Returns once a file's content and mode, or the names in a folder, are on the disk. */
export async function flushPath(target: string): Promise<void> {
    const handle = await open(target, 'r')
    try {
        await handle.sync()
    } finally {
        await handle.close()
    }
}

/** Tells files and folders apart whatever their names are, since one can be spelled in several ways. */
export function identity({dev, ino}: Pick<Stats, 'dev' | 'ino'>): string {
    return `${dev}:${ino}`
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
        await flushPath(path.dirname(file))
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
