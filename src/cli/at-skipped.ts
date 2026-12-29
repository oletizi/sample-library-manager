/** What is on the disk where a sample was moved to elsewhere, and that the scan does not tell of, such as what other programs left. */
import {constants, Dirent} from "node:fs"
import {access, readdir} from "node:fs/promises"
import path from "node:path"
import {statsIfAllowed} from "@/cli/args"
import {isUnreadable} from "@/manager/blob-store"
import {errorCode} from "@/manager/files"
import {ancestors} from "@/manager/paths"
import {isOfFinder, isOnList} from "@/manager/skipped-files"
import {LibraryPath} from "@/manager/types"

/** Whether the names in it can be listed and looked at. */
async function isOpen(folder: string): Promise<boolean> {
    try {
        await access(folder, constants.R_OK | constants.X_OK)
        return true
    } catch (e) {
        if (isUnreadable(e)) {
            return false
        }
        throw e
    }
}

/** Whether a skipped file is at a path of the library, or is what the path needs a folder for, or a skipped folder above it is closed. */
export async function isAtSkipped(folder: string, place: LibraryPath): Promise<boolean> {
    for (const name of [...ancestors(place), place]) {
        const file = path.join(folder, name)
        const found = await statsIfAllowed(file)
        if ((found?.isFile() && isOnList(name, true)) || (found?.isDirectory() && isOnList(name, false) && !await isOpen(file))) {
            return true
        }
    }
    return false
}

/** 'empty' is a folder with nothing in it, 'goes' one that is removed when all its samples are moved away, and 'stays' any other. */
export type FolderOnDisk = 'empty' | 'goes' | 'stays'

/** What a folder of the library holds. As when folders are removed, .DS_Store counts for nothing. */
export async function lookInto(folder: string, place: LibraryPath, isSample: (name: LibraryPath) => boolean): Promise<FolderOnDisk> {
    let entries: Dirent[]
    try {
        entries = (await readdir(path.join(folder, place), {withFileTypes: true})).filter(entry => !isOfFinder(entry))
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return 'empty'
        }
        if (isUnreadable(e)) {
            return 'stays'
        }
        throw e
    }
    for (const entry of entries) {
        const name = `${place}/${entry.name}`
        if (entry.isDirectory() ? await lookInto(folder, name, isSample) !== 'goes' : !isSample(name)) {
            return 'stays'
        }
    }
    return entries.length === 0 ? 'empty' : 'goes'
}
