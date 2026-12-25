import {lstat, mkdir, readdir, rename, rmdir, unlink} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushFolder, mapLimited, moveWithoutReplacing} from "@/manager/files"
import {isIgnored} from "@/manager/folder-scanner"

/** Changes the sample folder without ever replacing a file or following a link. */
export interface FolderWriter {
    /**
     * Moves a file into the sample folder, making parent folders. False, with nothing changed, if the name is
     * taken or something other than a folder, such as a link, is on the way.
     */
    place(from: string, name: string): Promise<boolean>
    /**
     * Takes a file out of the sample folder. Throws if a folder above it is no longer a real one: the name
     * may lead out of the library then.
     */
    take(name: string, to: string): Promise<void>
    /** A free name for a file whose own name is taken: `name (recovered).ext` in the nearest usable folder. */
    freeNameBeside(name: string): Promise<string>
    /** Removes those of the folders, and of the folders holding them, that hold nothing but .DS_Store. */
    removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<void>
    /** Returns once the names in all changed folders are on the disk. */
    flush(): Promise<void>
}

async function sameFile(a: string, b: string): Promise<boolean> {
    const [one, other] = await Promise.all([lstat(a), lstat(b)])
    return one.ino === other.ino && one.dev === other.dev
}

/** The folders holding a name, the nearest first, without the top one. */
export function foldersAbove(name: string): string[] {
    const found: string[] = []
    for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) {
        found.push(dir)
    }
    return found
}

/** The longest name in bytes on Linux. APFS allows 255 UTF-16 units, which are never more than the bytes. */
const NAME_BYTES = 255
/** Longer ones are not extensions but part of the name. */
const EXTENSION_BYTES = 32

/** `name (recovered).ext`, or `name (recovered 2).ext` and so on, with the name shortened to fit. */
export function recoveredName(name: string, number: number): string {
    const found = path.extname(name)
    const extension = Buffer.byteLength(found) > EXTENSION_BYTES ? '' : found
    const ending = ` (recovered${number === 1 ? '' : ` ${number}`})${extension}`
    const room = NAME_BYTES - Buffer.byteLength(ending)
    let stem = ''
    let bytes = 0
    // By visible character, so that none is cut in half.
    for (const {segment} of new Intl.Segmenter().segment(name.slice(0, name.length - extension.length))) {
        bytes += Buffer.byteLength(segment)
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

    function forgetFolders(): void {
        real.clear()
        real.add('.')
    }

    /** Whether the name is a folder reached without any link. */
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
            real.add(dir)
        }
        return true
    }

    async function place(from: string, name: string): Promise<boolean> {
        const dir = path.dirname(name)
        if (!await isRealFolder(dir, true)) {
            return false
        }
        const target = path.join(folder, name)
        changed.add(dir)
        try {
            await moveWithoutReplacing(from, target)
            return true
        } catch (e) {
            if (!(e instanceof ManagerError && e.code === 'PATH_TAKEN')) {
                throw e
            }
        }
        if (!await sameFile(from, target)) {
            return false
        }
        // An earlier move was interrupted when the file had both names.
        await unlink(from)
        return true
    }

    async function take(name: string, to: string): Promise<void> {
        // Asked anew each time, since a link may have taken a folder's place meanwhile.
        for (const dir of foldersAbove(name).reverse()) {
            if (!(await lstat(path.join(folder, dir))).isDirectory()) {
                throw new ManagerError('FOLDER_UNAVAILABLE',
                    `${dir} in ${folder} is no longer a folder. Nothing was lost: run the command again`, [dir])
            }
        }
        await rename(path.join(folder, name), to)
        changed.add(path.dirname(name))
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
        // The top folder can always be entered.
        for (const dir of [...foldersAbove(name), '.']) {
            if (!await isRealFolder(dir, true)) {
                continue
            }
            for (let number = 1; ; number++) {
                const beside = path.join(dir, recoveredName(path.basename(name), number))
                if (await isFree(beside)) {
                    return beside
                }
            }
        }
        throw new ManagerError('FOLDER_UNAVAILABLE', `There is no sample folder at ${folder}`, [folder])
    }

    async function removeIfEmpty(name: string): Promise<void> {
        const dir = path.join(folder, name)
        if (!await isRealFolder(name, false)) {
            return
        }
        const entries = await readdir(dir, {withFileTypes: true})
        if (!entries.every(isIgnored)) {
            return
        }
        for (const entry of entries) {
            await unlink(path.join(dir, entry.name))
        }
        try {
            await rmdir(dir)
        } catch (e) {
            // Something was put there just now, so the folder stays.
            if (errorCode(e) === 'ENOTEMPTY') {
                return
            }
            throw e
        }
        // On a disk that ignores case, the removed folder may be known under another spelling too.
        forgetFolders()
        changed.add(path.dirname(name))
    }

    async function removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<void> {
        const all = new Set<string>()
        for (const name of folders) {
            all.add(name)
            foldersAbove(name).forEach(dir => all.add(dir))
        }
        forgetFolders()
        // The longest first, so that a folder comes after those in it.
        for (const name of [...all].filter(name => !except.has(name)).sort((a, b) => b.length - a.length)) {
            await removeIfEmpty(name)
        }
    }

    async function flush(): Promise<void> {
        await mapLimited([...changed], 8, async name => {
            try {
                await flushFolder(path.join(folder, name))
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
