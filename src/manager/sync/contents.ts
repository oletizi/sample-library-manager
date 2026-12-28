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

/** By name and size, without reading them. */
export async function storedOf(store: BlobStore, contents: readonly Content[]):
    Promise<{held: readonly Content[]; lacking: readonly Content[]}> {
    const isHeld = await mapLimited(contents, FILES_AT_ONCE, content => store.holds(content))
    return {held: contents.filter((_, index) => isHeld[index]), lacking: contents.filter((_, index) => !isHeld[index])}
}
