import {lstat, mkdir, readdir, rmdir, unlink} from "node:fs/promises"
import path from "node:path"
import {BlobStore, hashFile} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushFolder, mapLimited, moveWithoutReplacing} from "@/manager/files"
import {isIgnored} from "@/manager/folder-scanner"
import {ContentHash, LibraryPath} from "@/manager/types"

/** Changes the sample folder without ever replacing a file or following a link. */
export interface FolderWriter {
    /**
     * Moves a file into the sample folder, making parent folders. False, with nothing changed, if the name is
     * taken or something other than a folder, such as a link, is on the way.
     */
    place(from: string, name: string): Promise<boolean>
    /**
     * Returns a file from aside to its old name: true. If that is taken, removes the file if it is stored
     * and its content is the one given, which is that of its state entry: null. Otherwise places it beside, and gives the path of that.
     */
    giveBack(from: string, name: string, unedited: ContentHash): Promise<true | null | LibraryPath>
    /** Notes that a file was taken from the folder, so that flush covers it. */
    left(name: string): void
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

export function createFolderWriter(folder: string, store: BlobStore): FolderWriter {
    const real = new Set<string>(['.'])
    const changed = new Set<string>()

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

    async function placeBeside(from: string, name: string): Promise<LibraryPath> {
        const {name: stem, ext} = path.parse(name)
        // The top folder can always be entered.
        for (const dir of [...foldersAbove(name), '.']) {
            if (!await isRealFolder(dir, true)) {
                continue
            }
            for (let number = 1; ; number++) {
                const beside = path.join(dir, `${stem} (recovered${number === 1 ? '' : ` ${number}`})${ext}`)
                if (await place(from, beside)) {
                    return beside.normalize('NFC')
                }
            }
        }
        throw new ManagerError('FOLDER_UNAVAILABLE', `Cannot put ${from} back into ${folder}`, [from])
    }

    async function giveBack(from: string, name: string, unedited: ContentHash): Promise<true | null | LibraryPath> {
        if (await place(from, name)) {
            return true
        }
        const {hash} = await hashFile(from)
        if (hash === unedited && await store.has(hash)) {
            await unlink(from)
            return null
        }
        return placeBeside(from, name)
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
        changed.add(path.dirname(name))
    }

    async function removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<void> {
        const all = new Set<string>()
        for (const name of folders) {
            all.add(name)
            foldersAbove(name).forEach(dir => all.add(dir))
        }
        // On a disk that ignores case, a removed folder may be known under another spelling too.
        const forget = () => {
            real.clear()
            real.add('.')
        }
        forget()
        // The longest first, so that a folder comes after those in it.
        for (const name of [...all].filter(name => !except.has(name)).sort((a, b) => b.length - a.length)) {
            await removeIfEmpty(name)
        }
        forget()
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

    return {place, giveBack, left: name => void changed.add(path.dirname(name)), removeEmpty, flush}
}
