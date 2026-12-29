import {randomUUID} from "node:crypto"
import {access, constants, link, lstat, mkdir, readdir, rename, rmdir, unlink} from "node:fs/promises"
import path from "node:path"
import {canHold, isTooLong} from "@/manager/disk-names"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushPath, isDenied, mapLimited, moveWithoutReplacing, PROBE_PREFIX} from "@/manager/files"
import {statsIfAny} from "@/manager/layout"
import {NAME_BYTES, nameBytes} from "@/manager/paths"
import {isOfFinder} from "@/manager/skipped-files"

/**
 * Changes the sample folder without ever replacing a file or following a link. What the system does not allow, as with
 * a locked file, a read-only folder or too long a path, is not done and no error: the caller has to go on without it.
 */
export interface FolderWriter {
    /**
     * Moves a file into the sample folder, making parent folders. False, with the file where it was, if the
     * name is taken, something other than a folder, such as a link, is on the way, or it is not allowed.
     */
    place(from: string, name: string): Promise<boolean>
    /**
     * Takes a file out of the sample folder; false, with nothing changed, if that is not allowed. Throws if a
     * folder above it is no longer a real one: the name may lead out of the library then.
     */
    take(name: string, to: string): Promise<boolean>
    /**
     * A free name for a file that cannot have its own: `name (recovered).ext` in the nearest usable folder.
     * Folders where placing was not allowed are passed over; it throws when none is left.
     */
    freeNameBeside(name: string): Promise<string>
    /**
     * Removes those of the folders, and of the folders holding them, that hold nothing but .DS_Store. A folder with
     * anything else that another program left stays. Returns those that may not be removed.
     */
    removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<string[]>
    /** Returns once the names in all changed folders are on the disk. */
    flush(): Promise<void>
}

async function sameFile(a: string, b: string): Promise<boolean> {
    const [one, other] = await Promise.all([lstat(a), statsIfAny(lstat, b)])
    return other !== null && one.ino === other.ino && one.dev === other.dev
}

/** Runs the work; false if the system does not allow it. */
async function unlessDenied(work: () => Promise<boolean>): Promise<boolean> {
    try {
        return await work()
    } catch (e) {
        if (isDenied(e)) {
            return false
        }
        throw e
    }
}

/** The folders holding a name, the nearest first, without the top one. */
export function foldersAbove(name: string): string[] {
    const found: string[] = []
    for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) {
        found.push(dir)
    }
    return found
}

/** Longer ones are not extensions but part of the name. */
const EXTENSION_BYTES = 32

/** `name (recovered).ext`, or `name (recovered 2).ext` and so on, with the name shortened to fit. */
export function recoveredName(name: string, number: number): string {
    const found = path.extname(name)
    const extension = nameBytes(found) > EXTENSION_BYTES ? '' : found
    const ending = ` (recovered${number === 1 ? '' : ` ${number}`})${extension}`
    const room = NAME_BYTES - nameBytes(ending)
    let stem = ''
    let bytes = 0
    // By visible character, so that none is cut in half.
    for (const {segment} of new Intl.Segmenter().segment(name.slice(0, name.length - extension.length))) {
        bytes += nameBytes(segment)
        if (bytes > room) {
            break
        }
        stem += segment
    }
    return stem + ending
}

export function createFolderWriter(folder: string): FolderWriter {
    const real = new Set<string>(['.'])
    const changed = new Set<string>()
    /** Folders where a file could not be placed because that was not allowed. */
    const closed = new Set<string>()

    function forgetFolders(): void {
        real.clear()
        real.add('.')
    }

    /** Whether the name is a folder reached without any link. Throws if it, or one above it, may not be read. */
    async function isRealFolder(name: string, create: boolean): Promise<boolean> {
        for (const dir of [...foldersAbove(path.join(name, 'x'))].reverse()) {
            if (real.has(dir)) {
                continue
            }
            try {
                if (!(await lstat(path.join(folder, dir))).isDirectory()) {
                    return false
                }
            } catch (e) {
                if (errorCode(e) !== 'ENOENT') {
                    throw e
                }
                if (!create) {
                    return false
                }
                await mkdir(path.join(folder, dir))
                changed.add(path.dirname(dir))
            }
            // Nobody could tell afterwards what is in it, and it could not be flushed either.
            await access(path.join(folder, dir), constants.R_OK | constants.X_OK)
            real.add(dir)
        }
        return true
    }

    async function place(from: string, name: string): Promise<boolean> {
        const dir = path.dirname(name)
        const target = path.join(folder, name)
        try {
            if (!await isRealFolder(dir, true)) {
                return false
            }
            changed.add(dir)
            await moveWithoutReplacing(from, target)
            return true
        } catch (e) {
            if (isDenied(e) || isTooLong(e)) {
                closed.add(dir)
            } else if (!(e instanceof ManagerError && e.code === 'PATH_TAKEN')) {
                throw e
            }
        }
        if (!await unlessDenied(() => sameFile(from, target))) {
            return false
        }
        // An earlier move was interrupted when the file had both names.
        await unlink(from)
        return true
    }

    /**
     * Linux may allow renaming a file of another user but not linking it, and so it could not be placed again.
     * That is tried before it is taken.
     */
    async function requireLinkable(file: string, dir: string): Promise<void> {
        if ((await lstat(file)).uid !== process.getuid?.()) {
            const probe = path.join(dir, `${PROBE_PREFIX}${randomUUID()}`)
            await link(file, probe)
            await unlink(probe)
        }
    }

    function take(name: string, to: string): Promise<boolean> {
        return unlessDenied(async () => {
            // Asked anew each time, since a link may have taken a folder's place meanwhile.
            for (const dir of foldersAbove(name).reverse()) {
                if (!(await lstat(path.join(folder, dir))).isDirectory()) {
                    throw new ManagerError('FOLDER_UNAVAILABLE',
                        `${dir} in ${folder} is no longer a folder. Nothing was lost: run the command again`, [dir])
                }
            }
            await requireLinkable(path.join(folder, name), path.dirname(to))
            await rename(path.join(folder, name), to)
            changed.add(path.dirname(name))
            return true
        })
    }

    async function isFree(name: string): Promise<boolean> {
        try {
            await lstat(path.join(folder, name))
            return false
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                return true
            }
            throw e
        }
    }

    async function freeNameBeside(name: string): Promise<string> {
        for (const dir of [...foldersAbove(name), '.']) {
            // Any name that is tried here is about as long.
            const isUsable = !closed.has(dir) && await canHold(folder, path.join(dir, recoveredName(path.basename(name), 1000)))
            if (!isUsable || !await unlessDenied(() => isRealFolder(dir, true))) {
                continue
            }
            for (let number = 1; ; number++) {
                const beside = path.join(dir, recoveredName(path.basename(name), number))
                if (await isFree(beside)) {
                    return beside
                }
            }
        }
        throw new ManagerError('FOLDER_UNAVAILABLE', `${name} cannot be put back into ${folder}, because files may `
            + 'not be placed there now. It is safe in the library data: make the folder writable and run the '
            + 'command again', [name])
    }

    /** False if it is empty but may not be removed. */
    async function removeIfEmpty(name: string): Promise<boolean> {
        const dir = path.join(folder, name)
        if (!await isRealFolder(name, false)) {
            return true
        }
        const entries = await readdir(dir, {withFileTypes: true})
        if (!entries.every(isOfFinder)) {
            return true
        }
        for (const entry of entries) {
            await unlink(path.join(dir, entry.name))
        }
        try {
            await rmdir(dir)
        } catch (e) {
            // Something was put there just now, so the folder stays.
            if (errorCode(e) === 'ENOTEMPTY') {
                return true
            }
            throw e
        }
        // On a disk that ignores case, the removed folder may be known under another spelling too.
        forgetFolders()
        changed.add(path.dirname(name))
        return true
    }

    async function removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<string[]> {
        const all = new Set<string>()
        for (const name of folders) {
            all.add(name)
            foldersAbove(name).forEach(dir => all.add(dir))
        }
        forgetFolders()
        const stayed: string[] = []
        // The longest first, so that a folder comes after those in it.
        for (const name of [...all].filter(name => !except.has(name)).sort((a, b) => b.length - a.length)) {
            if (!await unlessDenied(() => removeIfEmpty(name))) {
                stayed.push(name)
            }
        }
        return stayed
    }

    async function flush(): Promise<void> {
        await mapLimited([...changed], 8, async name => {
            try {
                await flushPath(path.join(folder, name))
            } catch (e) {
                // Removed again since, or a file took the place of a folder above it.
                if (errorCode(e) !== 'ENOENT' && errorCode(e) !== 'ENOTDIR') {
                    throw e
                }
            }
        })
        changed.clear()
    }

    return {place, take, freeNameBeside, removeEmpty, flush}
}
