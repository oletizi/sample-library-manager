import {lstat} from "node:fs/promises"
import path from "node:path"
import {errorCode} from "@/manager/files"

/** Every system that this runs on allows paths, and names in them, of at least so many bytes, so it need not be asked. */
const SURE_PATH_BYTES = 512
const SURE_NAME_BYTES = 128

/** Whether the error says that the disk cannot have such a path, wherever its folders are. */
export function isTooLong(error: unknown): boolean {
    return errorCode(error) === 'ENAMETOOLONG'
}

async function isRefused(file: string): Promise<boolean> {
    try {
        await lstat(file)
        return false
    } catch (e) {
        return isTooLong(e)
    }
}

/**
 * Whether the system allows a name at this place, be there a file or not. How long the whole path may be, with the
 * folder that it is in, differs between systems, and so may the length of one name between disks.
 */
export async function canHold(folder: string, name: string): Promise<boolean> {
    const file = path.join(folder, name)
    if (Buffer.byteLength(file) >= SURE_PATH_BYTES && await isRefused(file)) {
        return false
    }
    // Where a folder on the way is missing, the system does not get to look at the names below it.
    for (const part of name.split('/')) {
        if (Buffer.byteLength(part) >= SURE_NAME_BYTES && await isRefused(path.join(folder, part))) {
            return false
        }
    }
    return true
}
