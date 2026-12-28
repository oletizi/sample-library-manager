/**
 * Folders that another machine has put files into. Anything can be in one: links, folders in the place of files, odd
 * names. Whatever it is, nothing outside such a folder is read, altered or removed.
 */
import {chmod, lstat, readdir, rm} from "node:fs/promises"
import path from "node:path"
import {errorCode, mapLimited} from "@/manager/files"
import {statsIfAny} from "@/manager/layout"
import {CONTENT_HASH} from "@/manager/record"
import {ContentHash} from "@/manager/types"

/** The folders of a store. What lies beside them in a folder that arrived is not looked at. */
export const FIRST_DIGITS = /^[0-9a-f]{2}$/
const FILES_AT_ONCE = 8
/** How often removing starts again if something is still being written into the folder. */
const REMOVE_RETRIES = 5

export interface Arrived {
    /** Those that are files at `<first 2 digits>/<hash>`. Nobody has checked their content yet. */
    readonly files: readonly ContentHash[]
    /** What has such a name but is no file. */
    readonly others: readonly ContentHash[]
}

/** What is there by the names that the audio store gives. All other names are left out. */
export async function listArrived(folder: string): Promise<Arrived> {
    const files: ContentHash[] = []
    const others: ContentHash[] = []
    if (!(await statsIfAny(lstat, folder))?.isDirectory()) {
        return {files, others}
    }
    // The modes come from the other machine as well.
    await chmod(folder, 0o700)
    for (const entry of await readdir(folder, {withFileTypes: true})) {
        if (!entry.isDirectory() || !FIRST_DIGITS.test(entry.name)) {
            continue
        }
        const within = path.join(folder, entry.name)
        await chmod(within, 0o700)
        for (const found of await readdir(within, {withFileTypes: true})) {
            if (CONTENT_HASH.test(found.name) && found.name.slice(0, 2) === entry.name) {
                (found.isFile() ? files : others).push(found.name)
            }
        }
    }
    await mapLimited(files, FILES_AT_ONCE, hash => chmod(path.join(folder, hash.slice(0, 2), hash), 0o600))
    return {files, others}
}

/** Lets its owner open and change a folder and all below it. Links are not followed. Another process may be removing it too. */
async function unlock(folder: string): Promise<void> {
    if (!(await statsIfAny(lstat, folder))?.isDirectory()) {
        return
    }
    try {
        await chmod(folder, 0o700)
        for (const entry of await readdir(folder, {withFileTypes: true})) {
            if (entry.isDirectory()) {
                await unlock(path.join(folder, entry.name))
            }
        }
    } catch (e) {
        if (errorCode(e) !== 'ENOENT') {
            throw e
        }
    }
}

/** Removes the folder with all that is in it; of a link only the link. */
export async function removeArrived(folder: string): Promise<void> {
    // Before anything is removed: rm would give up at the first folder that it cannot open, but go on with others behind our back.
    await unlock(folder)
    await rm(folder, {recursive: true, force: true, maxRetries: REMOVE_RETRIES})
}
