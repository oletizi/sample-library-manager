/** A file with content hashes, sorted, one on a line. */
import {readFile} from "node:fs/promises"
import {ManagerError} from "@/manager/errors"
import {errorCode, replaceFile} from "@/manager/files"
import {CONTENT_HASH} from "@/manager/record"
import {ContentHash} from "@/manager/types"

/** Empty if there is no file. `whatIfBad` says what the file is and what to do: such a list is only deleted, and made anew. */
export async function loadHashes(file: string, whatIfBad: string): Promise<ReadonlySet<ContentHash>> {
    const bad = (): ManagerError => new ManagerError('BAD_RECORD', whatIfBad, [file])
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return new Set()
        }
        if (errorCode(e) === 'EISDIR') {
            throw bad()
        }
        throw e
    }
    const hashes = text.split('\n').slice(0, -1)
    if ((text !== '' && !text.endsWith('\n')) || !hashes.every(hash => CONTENT_HASH.test(hash))) {
        throw bad()
    }
    return new Set(hashes)
}

export const saveHashes = (file: string, hashes: ReadonlySet<ContentHash>): Promise<void> =>
    replaceFile(file, handle => handle.writeFile([...hashes].sort().map(hash => `${hash}\n`).join('')))

/** For `whatIfBad`, where whoever reads the list says the rest. */
export const NOT_A_LIST = 'it is not a list of hashes'

/** What is wrong with such a file, from what reading or writing it has thrown. Any other error than one of the file is thrown. */
export function reasonOf(e: unknown): string {
    if (e instanceof ManagerError) {
        if (e.code === 'BAD_RECORD') {
            return e.message
        }
        throw e
    }
    if (errorCode(e) === undefined) {
        throw e
    }
    return String(e).replace(/^Error: /, '')
}
