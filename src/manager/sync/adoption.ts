/** Taking in audio that has arrived from another machine, whichever of the two has connected. */
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {Layout} from "@/manager/layout"
import {Content, ContentHash} from "@/manager/types"

export interface Adoption {
    readonly held: readonly ContentHash[]     // of those expected: stored durably, and the stored file has this hash
    readonly refused: readonly string[]       // arrived, but not with the content of its name
}

/** Where the audio lies that this machine fetches from the one with this ID, until it is checked. */
export const fetchedFrom = ({incoming}: Pick<Layout, 'incoming'>, id: string): string => path.join(incoming, 'fetched', id)
/** The same for what that machine delivers here by itself. */
export const deliveredBy = ({incoming}: Pick<Layout, 'incoming'>, id: string): string => path.join(incoming, 'delivered', id)

/**
 * Takes in all sound audio in the folder, also what was not expected, and removes the rest. What was expected but is not
 * there can be in the store already. That is read before it counts as held.
 */
export async function takeIn(store: BlobStore, folder: string, expected: readonly Content[]): Promise<Adoption> {
    const {adopted, refused} = await store.adopt(folder)
    const arrived = new Set(adopted.map(({hash}) => hash))
    const hashes = [...new Set(expected.map(({hash}) => hash))]
    const confirmed = new Set(await store.confirm(hashes.filter(hash => !arrived.has(hash))))
    return {held: hashes.filter(hash => arrived.has(hash) || confirmed.has(hash)), refused}
}
