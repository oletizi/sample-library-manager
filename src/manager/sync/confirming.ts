/** Reading stored audio because another machine asks for it, so that it can let go of its own copy. */
import {BlobStore} from "@/manager/blob-store"
import {noteDamage} from "@/manager/damaged-audio"
import {mapLimited} from "@/manager/files"
import {Layout} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import {MachineIdentity} from "@/manager/sync/types"
import {Content, ContentHash} from "@/manager/types"

export interface Confirmation {
    /** As it is once everything was read. */
    readonly machine: MachineIdentity
    /** Each once. */
    readonly sound: readonly ContentHash[]
}

const FILES_AT_ONCE = 8

/**
 * Reads each of the contents from the store now, whatever is known of it, and tells which are there with the right hash and size, and
 * durable. Notes those that are damaged, for the next sync of this machine. If that list cannot be used, whatever its owner runs here
 * tells so: the answer has no place for it.
 */
export async function readToConfirm(layout: Pick<Layout, 'machine' | 'damaged'>, store: BlobStore,
                                    contents: readonly Content[]): Promise<Confirmation> {
    const hashes = [...new Set(contents.map(({hash}) => hash))]
    const read = new Set(await store.confirm(hashes))
    const others = hashes.filter(hash => !read.has(hash))
    if (others.length > 0) {
        // It reads these again, and leaves out what is only missing.
        await noteDamage(layout, store, others)
    }
    // What has the right hash has only one size. Whoever asks with another one means something else.
    const asked = contents.filter(({hash}) => read.has(hash))
    const isRight = await mapLimited(asked, FILES_AT_ONCE, content => store.holds(content))
    const wrong = new Set(asked.filter((_, index) => !isRight[index]).map(({hash}) => hash))
    // Last of all, as the role can have been taken away during the reading.
    const {id, name, archive} = await loadMachine(layout.machine)
    return {machine: {id, name, archive}, sound: hashes.filter(hash => read.has(hash) && !wrong.has(hash))}
}
