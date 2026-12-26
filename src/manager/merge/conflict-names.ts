import {createHash} from "node:crypto"
import path from "node:path"
import {cutToBytes, NAME_BYTES, nameBytes} from "@/manager/paths"
import {ContentHash, LibraryPath, SampleId} from "@/manager/types"

/** With the dot. A longer one is not an extension but part of the name, so that there is always room for a tag. */
const EXTENSION_BYTES = 16

/** The ID of the copy that shows a content of a sample, the same on every machine. */
export function copyId(source: SampleId, hash: ContentHash): SampleId {
    const digits = createHash('sha256').update(`${source}\n${hash}`).digest('hex')
    return [digits.slice(0, 8), digits.slice(8, 12), digits.slice(12, 16), digits.slice(16, 20), digits.slice(20, 32)]
        .join('-')
}

/** `kick (conflict <tag>).wav` for `kick.wav`, with the part before the tag shortened if the name is too long. */
export function conflictName(file: LibraryPath, tag: string): LibraryPath {
    const start = file.lastIndexOf('/') + 1
    const name = file.slice(start)
    const found = path.posix.extname(name)
    const extension = nameBytes(found) > EXTENSION_BYTES ? '' : found
    const ending = ` (conflict ${tag})${extension}`
    const stem = name.slice(0, name.length - extension.length)
    return file.slice(0, start) + cutToBytes(stem, NAME_BYTES - nameBytes(ending)) + ending
}
