/** Which contents a history needs, and which of them are stored here. */
import {BlobStore} from "@/manager/blob-store"
import {mapLimited} from "@/manager/files"
import {Content, ContentHash, SampleId, SampleRecord} from "@/manager/types"

const FILES_AT_ONCE = 8

export const contentsOf = (contents: ReadonlyMap<ContentHash, number>): readonly Content[] =>
    [...contents].map(([hash, size]) => ({hash, size}))

export const liveOf = (records: ReadonlyMap<SampleId, SampleRecord>): readonly SampleRecord[] =>
    [...records.values()].filter(({deleted}) => !deleted)

/** What live samples have now, each content once. */
export const liveContents = (records: ReadonlyMap<SampleId, SampleRecord>): readonly Content[] =>
    contentsOf(new Map(liveOf(records).map(({content: {hash, size}}) => [hash, size])))

/**
 * By name and size, without reading them. Both lists keep the order given. The store is asked in the order of the hashes, which is
 * that of its folders: at random, a large library has the system look up the same folders again and again.
 */
export async function storedOf(store: BlobStore, contents: readonly Content[]):
    Promise<{held: readonly Content[]; lacking: readonly Content[]}> {
    const ordered = [...contents].sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)
    const isHeld = await mapLimited(ordered, FILES_AT_ONCE, content => store.holds(content))
    const found = new Set(ordered.filter((_, index) => isHeld[index]))
    return {held: contents.filter(content => found.has(content)), lacking: contents.filter(content => !found.has(content))}
}
