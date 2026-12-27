import {BlobStore} from "@/manager/blob-store"
import {FileCloner} from "@/manager/file-cloner"
import {ContentHash} from "@/manager/types"

/**
 * Copies contents out of the store to the targets. The targets' names must all differ, so that a command can
 * copy many of them at once; so there is one copy of each content from the store, and further ones are made
 * from those, since in the store the same content has one name.
 */
export async function cloneContents(cloner: FileCloner, store: BlobStore,
    copies: readonly {hash: ContentHash; to: string}[], stagingDir: string): Promise<void> {
    const made = new Map<ContentHash, string[]>()
    for (let rest = copies; rest.length > 0;) {
        const pairs: {from: string; to: string}[] = []
        const sources = new Map([...made].map(([hash, files]) => [hash, [...files]]))
        const later: {hash: ContentHash; to: string}[] = []
        for (const copy of rest) {
            const unused = sources.get(copy.hash) ?? [store.pathOf(copy.hash)]
            sources.set(copy.hash, unused)
            const from = unused.pop()
            if (from === undefined) {
                later.push(copy)
                continue
            }
            pairs.push({from, to: copy.to})
            const files = made.get(copy.hash) ?? []
            made.set(copy.hash, files)
            files.push(copy.to)
        }
        await cloner.clone(pairs, stagingDir)
        rest = later
    }
}
