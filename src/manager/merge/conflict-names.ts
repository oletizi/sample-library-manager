import {createHash} from "node:crypto"
import path from "node:path"
import {ContentHash, LibraryPath, SampleId} from "@/manager/types"

/** The longest name of a file, in bytes: Linux allows no more, and macOS then allows it too. */
const NAME_BYTES = 255
/** With the dot. A longer one is not an extension but part of the name, so that there is always room for a tag. */
const EXTENSION_BYTES = 16

/** Counted decomposed, the longest form in which a system may keep the name. */
function bytesOf(text: string): number {
    return Buffer.byteLength(text.normalize('NFD'))
}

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
    const extension = bytesOf(found) > EXTENSION_BYTES ? '' : found
    const ending = ` (conflict ${tag})${extension}`
    const stem = name.slice(0, name.length - extension.length)
    let room = NAME_BYTES - bytesOf(ending)
    let end = 0
    // By code point. What is seen as one character depends on the version of Unicode, and so on the machine.
    for (const character of stem) {
        room -= bytesOf(character)
        if (room < 0) {
            break
        }
        end += character.length
    }
    return file.slice(0, start) + stem.slice(0, end) + ending
}
