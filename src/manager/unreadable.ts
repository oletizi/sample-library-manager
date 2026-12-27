/** Files and folders that the system does not let us read. Nobody can tell what they hold, so all of it is protected. */
import {access, constants} from "node:fs/promises"
import path from "node:path"
import {hashFile, isUnreadable} from "@/manager/blob-store"
import {isTooLong} from "@/manager/disk-names"
import {ManagerError} from "@/manager/errors"
import {mapLimited} from "@/manager/files"
import {ancestors, pathKey} from "@/manager/paths"
import {ContentHash, LibraryPath} from "@/manager/types"

export interface Unreadable {
    /** In NFC, and '.' for the sample folder itself. */
    readonly path: LibraryPath
    /** What is in a folder that cannot be read is not known at all. */
    readonly kind: 'file' | 'folder'
    /** Whether the reason is that its whole path is too long for this disk. Otherwise it may not be read, or cannot. */
    readonly isTooLong: boolean
}

const FILES_AT_ONCE = 8

/** What an error says about a file or folder, or null if it is of another kind, such as too many open files. */
export function asUnreadable(error: unknown, name: string, kind: Unreadable['kind']): Unreadable | null {
    return isTooLong(error) || isUnreadable(error)
        ? {path: name === '' ? '.' : name.normalize('NFC'), kind, isTooLong: isTooLong(error)} : null
}

/** Finds what keeps it unknown whether there is a file at a path, or what it holds: that file, or a folder it is in. */
export function hiddenBy<T extends Pick<Unreadable, 'path'>>(unreadable: readonly T[]): (path: LibraryPath) => T | undefined {
    const byKey = new Map(unreadable.map(each => [pathKey(each.path), each]))
    const top = byKey.get('.')
    return name => {
        const key = pathKey(name)
        return top ?? [key, ...ancestors(key)].map(each => byKey.get(each)).find(each => each !== undefined)
    }
}

/** The hash of a file, or null if it cannot be read. */
export async function hashIfReadable(file: string): Promise<ContentHash | null> {
    try {
        return (await hashFile(file)).hash
    } catch (e) {
        if (asUnreadable(e, file, 'file')) {
            return null
        }
        throw e
    }
}

/** Which of the files, given by name below the folder, may not be read. Reads none of them. */
export async function findUnreadable(folder: string, names: readonly string[]): Promise<readonly Unreadable[]> {
    const found = await mapLimited(names, FILES_AT_ONCE, async name => {
        try {
            await access(path.join(folder, name), constants.R_OK)
            return null
        } catch (e) {
            // One that is gone, or cannot be asked about for another reason, is found out about when it is read.
            return asUnreadable(e, name, 'file')
        }
    })
    return found.flatMap(each => each ?? [])
}

function quoted(found: readonly Pick<Unreadable, 'path'>[]): string {
    return found.map(({path: name}) => name === '.' ? 'the library folder itself' : JSON.stringify(name)).join(', ')
}

/** Refuses work that needs what these hold. `otherwise` is what else the owner can do than make them readable. */
export function cannotRead(found: readonly Pick<Unreadable, 'path' | 'isTooLong'>[],
    otherwise = 'move it out of the library folder'): ManagerError {
    const long = found.filter(each => each.isTooLong)
    const closed = found.filter(each => !each.isTooLong)
    const message = [
        ...closed.length === 0 ? [] : [`Cannot be read, so nobody can tell what it holds: ${quoted(closed)}. Make it readable, `
            + `or ${otherwise}, and then type the command again`],
        ...long.length === 0 ? [] : [`Cannot be read, as its whole path is too long for this disk: ${quoted(long)}. Give the `
            + 'folders that it is in shorter names, and then type the command again'],
    ]
    return new ManagerError('UNREADABLE_FILE', message.join('. '), [...new Set(found.map(each => each.path))])
}
