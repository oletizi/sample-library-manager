/** Where a sample cannot be moved to because of what other programs left, of which neither the scan nor the plan of a move tells more. */
import {constants} from "node:fs"
import {access} from "node:fs/promises"
import path from "node:path"
import {statsIfAllowed} from "@/cli/args"
import {isUnreadable} from "@/manager/blob-store"
import {ancestors} from "@/manager/paths"
import {isOnList} from "@/manager/skipped-files"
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
