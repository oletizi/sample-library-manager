import {ChangeId} from "@/manager/types"

export interface Machine {
    readonly id: string
    readonly name: string
}

const CHUNK = 64 * 1024

/** Who and when, for a commit. Characters that git cannot keep in a name are left out. */
export function signature(machine: Machine, at: Date): string {
    const clean = (text: string) => text.replace(/[<>\n\0]/g, '')
    const id = clean(machine.id)
    return `${clean(machine.name) || id} <${id}@machine.invalid> ${Math.floor(at.getTime() / 1000)} +0000`
}

function data(text: string): string {
    return `data ${Buffer.byteLength(text)}\n${text}\n`
}

/** A file of the journal and its new text; null removes it. */
export type FileChange = readonly [file: string, text: string | null]

/**
 * The fast-import commands for one commit. It begins with the files of its first parent, whatever others it has.
 * A record that could not be read back stops the stream.
 */
export function* importStream(ref: string, parents: readonly ChangeId[], who: string, message: string,
                       files: Iterable<FileChange>): Generator<string> {
    let chunk = `commit ${ref}\nauthor ${who}\ncommitter ${who}\n${data(message)}`
        + parents.map((parent, index) => `${index === 0 ? 'from' : 'merge'} ${parent}\n`).join('')
    for (const [file, text] of files) {
        chunk += text === null ? `D ${file}\n` : `M 100644 inline ${file}\n${data(text)}`
        if (chunk.length >= CHUNK) {
            yield chunk
            chunk = ''
        }
    }
    // With --done, a stream that is cut off is an error rather than a shorter commit.
    yield `${chunk}done\n`
}
