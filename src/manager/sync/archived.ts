/** What each archive has said that it holds: `archived/<its ID>`, a sorted list of hashes, one on a line. */
import {mkdir, readFile, rm} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, replaceFile} from "@/manager/files"
import {Layout} from "@/manager/layout"
import {CONTENT_HASH} from "@/manager/record"
import {requireMachineId} from "@/manager/sync/wire"
import {ContentHash} from "@/manager/types"

type Place = Pick<Layout, 'archived'>

function fileOf({archived}: Place, id: string): string {
    requireMachineId(id)
    return path.join(archived, id)
}

/** Empty if that machine has not been asked yet. */
export async function loadArchived(layout: Place, id: string): Promise<ReadonlySet<ContentHash>> {
    const file = fileOf(layout, id)
    const bad = (): ManagerError => new ManagerError('BAD_RECORD', `Bad list of what an archive holds: ${file}. Delete it; the next `
        + 'sync with that machine makes a new one', [file])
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

/** Replaces the list. Whoever calls this holds `sync.lock`. */
export async function saveArchived(layout: Place, id: string, hashes: ReadonlySet<ContentHash>): Promise<void> {
    const file = fileOf(layout, id)
    await mkdir(layout.archived, {recursive: true})
    await replaceFile(file, handle => handle.writeFile([...hashes].sort().map(hash => `${hash}\n`).join('')))
}

/** Whoever calls this holds `sync.lock`. */
export async function dropArchived(layout: Place, id: string): Promise<void> {
    await rm(fileOf(layout, id), {force: true})
}
