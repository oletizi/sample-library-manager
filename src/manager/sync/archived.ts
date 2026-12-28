/** What each archive has said that it holds: `archived/<its ID>`, a sorted list of hashes, one on a line. */
import {mkdir, rm} from "node:fs/promises"
import path from "node:path"
import {loadHashes, saveHashes} from "@/manager/hash-list"
import {Layout} from "@/manager/layout"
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
    return loadHashes(file, `Bad list of what an archive holds: ${file}. Delete it; the next sync with that machine makes a new one`)
}

/** Replaces the list. Whoever calls this holds `sync.lock`. */
export async function saveArchived(layout: Place, id: string, hashes: ReadonlySet<ContentHash>): Promise<void> {
    const file = fileOf(layout, id)
    await mkdir(layout.archived, {recursive: true})
    await saveHashes(file, hashes)
}

/** Whoever calls this holds `sync.lock`. */
export async function dropArchived(layout: Place, id: string): Promise<void> {
    await rm(fileOf(layout, id), {force: true})
}
