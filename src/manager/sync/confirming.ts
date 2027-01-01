/** Reading stored audio because another machine asks for it, so that it can let go of its own copy. */
import {lstat, realpath} from "node:fs/promises"
import path from "node:path"
import {BlobStore, isUnreadable} from "@/manager/blob-store"
import {damagedOf, listDamaged} from "@/manager/damaged-audio"
import {errorCode, identity, mapLimited} from "@/manager/files"
import {Layout} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import {hasMark} from "@/manager/sync/store-mark"
import {MachineIdentity} from "@/manager/sync/types"
import {Content, ContentHash} from "@/manager/types"

export interface Confirmation {
    /** As it is once everything was read. */
    readonly machine: MachineIdentity
    readonly sharesStore: boolean
    /** Each once. */
    readonly sound: readonly ContentHash[]
}

const FILES_AT_ONCE = 8

/** A file of the store itself, with what changes if another file takes its place or it is written to, also if its time is put back then. */
interface OwnFile {
    readonly size: number
    readonly mark: string
}

/**
 * What is at the place of a content. `linked` is what a link leads to: that is not kept by this library, and can even be the file of
 * the machine that asks. The store as a whole can be a link. Null if there is no file, or nobody can tell.
 */
async function lookAt(store: BlobStore, root: string, hash: ContentHash): Promise<OwnFile | 'linked' | null> {
    const file = store.pathOf(hash)
    try {
        const stats = await lstat(file)
        if (stats.isSymbolicLink()) {
            return 'linked'
        }
        if (!stats.isFile()) {
            return null
        }
        if (!(await realpath(file)).startsWith(`${await realpath(root)}${path.sep}`)) {
            return 'linked'
        }
        return {size: stats.size, mark: `${identity(stats)} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`}
    } catch (e) {
        const code = errorCode(e)
        if (code === 'ELOOP') {
            return 'linked'
        }
        if (code === 'ENOENT' || code === 'ENOTDIR' || isUnreadable(e)) {
            return null
        }
        throw e
    }
}

async function whoAnswers(layout: Pick<Layout, 'machine'>): Promise<MachineIdentity> {
    const {id, name, archive} = await loadMachine(layout.machine)
    return {id, name, archive}
}

/**
 * Reads each of the contents from the store now, whatever is known of it, and tells which are there with the right hash and size, as
 * files of the store itself, and durable. Lists those that are damaged, for the next sync of this machine. If that list cannot be used,
 * whatever its owner runs here tells so: the answer has no place for it.
 *
 * `mark` is the name of a file that the asker has in its store now, which `requireMark` has let pass. If that is in our store too, both
 * are one, and what is read here is what the asker is about to remove: then nothing is sound.
 */
export async function readToConfirm(layout: Pick<Layout, 'machine' | 'damaged' | 'store'>, store: BlobStore,
                                    contents: readonly Content[], mark: string): Promise<Confirmation> {
    const sharedWith = async (): Promise<Confirmation | null> => {
        const sharesStore = await hasMark(layout.store, mark)
        return sharesStore ? {machine: await whoAnswers(layout), sharesStore, sound: []} : null
    }
    // First, as reading takes long.
    const known = await sharedWith()
    if (known) {
        return known
    }
    const hashes = [...new Set(contents.map(({hash}) => hash))]
    const look = async () => {
        const found = await mapLimited(hashes, FILES_AT_ONCE, hash => lookAt(store, layout.store, hash))
        return new Map(hashes.map((hash, index) => [hash, found[index]]))
    }
    const before = await look()
    // A link is not even read: it can lead anywhere.
    const read = new Set(await store.confirm(hashes.filter(hash => {
        const found = before.get(hash)
        return found && found !== 'linked'
    })))
    const damaged = await damagedOf(store, hashes.filter(hash => !read.has(hash) && before.get(hash) !== 'linked'))
    if (damaged.size > 0) {
        await listDamaged(layout, damaged)
    }
    // Once more, so that what was looked at is what was read.
    const after = await look()
    const isOwn = ({hash, size}: Content): boolean => {
        const [was, is] = [before.get(hash), after.get(hash)]
        // What has the right hash has only one size. Whoever asks with another one means something else.
        return !!was && !!is && was !== 'linked' && is !== 'linked' && was.mark === is.mark && is.size === size
    }
    const wrong = new Set(contents.filter(content => !isOwn(content)).map(({hash}) => hash))
    // Last of all, as the role can have been taken away during the reading, or another folder put in the place of the store.
    return await sharedWith()
        ?? {machine: await whoAnswers(layout), sharesStore: false, sound: hashes.filter(hash => read.has(hash) && !wrong.has(hash))}
}
