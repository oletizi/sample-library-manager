/** Names for a file that goes beside the one whose name it would have: `kick (edited copy).wav`, `kick (edited copy 2).wav`. */
import {cutToBytes, NAME_BYTES, nameBytes, pathKey} from "@/manager/paths"
import {LibraryPath} from "@/manager/types"

/** What a copy is called in its name. */
export type CopyWords = 'edited copy' | 'other version'

/** Longer ones are not extensions but part of the name. */
const EXTENSION_BYTES = 32

/** The parts of a path around the words for a copy. The name is cut where there would be no room for those. */
function aroundCopy(wanted: LibraryPath, words: CopyWords): readonly [stem: string, extension: string] {
    // With any number that there can be.
    const copyBytes = nameBytes(` (${words} 1000000000)`)
    const start = wanted.lastIndexOf('/') + 1
    const dot = wanted.lastIndexOf('.')
    const end = dot > start ? dot : wanted.length
    if (nameBytes(wanted.slice(start)) + copyBytes <= NAME_BYTES) {
        return [wanted.slice(0, end), wanted.slice(end)]
    }
    const extension = nameBytes(wanted.slice(end)) > EXTENSION_BYTES ? '' : wanted.slice(end)
    const name = wanted.slice(start, wanted.length - extension.length)
    return [wanted.slice(0, start) + cutToBytes(name, NAME_BYTES - copyBytes - nameBytes(extension)), extension]
}

/** What a path has where a copy of the wanted one has its words, in lower case; null if it is not such a copy. */
function wordsIn(path: LibraryPath, wanted: LibraryPath, words: CopyWords): string | null {
    const key = pathKey(path)
    const [head, tail] = aroundCopy(wanted, words).map(pathKey)
    const isShaped = key.startsWith(head) && key.endsWith(tail) && key.length > head.length + tail.length
    const own = isShaped ? key.slice(head.length, key.length - tail.length) : ''
    return own.startsWith(` (${words}`) && /^(?: [1-9][0-9]*)?\)$/.test(own.slice(words.length + 2)) ? own : null
}

/** Whether a path is one that CopyNames gives beside the wanted one. The first copy has no number, and no other has 1. */
export function isCopyName(path: LibraryPath, wanted: LibraryPath, words: CopyWords): boolean {
    const own = wordsIn(path, wanted, words)
    return own !== null && own !== ` (${words} 1)`
}

/** What is in the way. `file` is the one that needs a name, which is not in its own way. */
export interface Room {
    /** Whether no name in that folder can be had. */
    isBelowFile(path: LibraryPath, file: LibraryPath): boolean
    isFree(path: LibraryPath, file: LibraryPath): boolean
}

/** Gives out names for copies, beside the given path. */
export class CopyNames {
    /** Per wanted path, the number to try next: the ones before it are in use, and stay so. */
    private readonly next = new Map<string, number>()

    /** `inUse` is how many paths there are at most that can be in the way. */
    constructor(private readonly words: CopyWords, private readonly room: Room, private readonly inUse: number) {
    }

    /** Null if no name in that folder can be had. */
    find(wanted: LibraryPath, file: LibraryPath): LibraryPath | null {
        const {words, room} = this
        if (room.isBelowFile(wanted, file)) {
            return null
        }
        const [stem, extension] = aroundCopy(wanted, words)
        // The file may already be where a copy belongs, below the numbers still to be tried.
        const own = wordsIn(file, wanted, words)
        if (own !== null && room.isFree(`${stem}${own}${extension}`, file)) {
            return `${stem}${own}${extension}`
        }
        const wantedKey = pathKey(wanted)
        // Each path in use takes at most one number, so one of these is free.
        for (let n = this.next.get(wantedKey) ?? 1; n <= this.inUse + 1; n++) {
            const name = `${stem} (${words}${n === 1 ? '' : ` ${n}`})${extension}`
            if (room.isFree(name, file)) {
                this.next.set(wantedKey, n + 1)
                return name
            }
        }
        return null
    }
}
