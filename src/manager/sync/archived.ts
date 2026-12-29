/**
 * What each archive has said that it holds: `archived/<its ID>`, a sorted list of hashes, one on a line. A list that cannot be used stops
 * nothing: it confirms nothing then, the owner is told, and the next sync with that machine writes it anew.
 */
import {randomUUID} from "node:crypto"
import {lstat, mkdir, rename, rm} from "node:fs/promises"
import path from "node:path"
import {loadHashes, NOT_A_LIST, reasonOf, saveHashes} from "@/manager/hash-list"
import {Layout, statsIfAny} from "@/manager/layout"
import {requireMachineId} from "@/manager/sync/wire"
import {ContentHash} from "@/manager/types"

type Place = Pick<Layout, 'archived'>

function fileOf({archived}: Place, id: string): string {
    requireMachineId(id)
    return path.join(archived, id)
}

export interface Archived {
    readonly hashes: ReadonlySet<ContentHash>
    /** Why the list could not be used, and what to do; null if it could. */
    readonly trouble: string | null
}

/** Empty if that machine has not been asked yet, or if the list cannot be used. */
export async function loadArchived(layout: Place, id: string): Promise<Archived> {
    const file = fileOf(layout, id)
    try {
        return {hashes: await loadHashes(file, NOT_A_LIST), trouble: null}
    } catch (e) {
        return {
            hashes: new Set(),
            trouble: `The list of what an archive has confirmed to have could not be read: ${file} (${reasonOf(e)}). What was on it counts as not `
                + 'confirmed for now. The next sync with that machine makes a new list: sample-library sync',
        }
    }
}

/** A file cannot take the place of a folder. What is in that is not ours, so it is put beside. */
async function makeRoom(file: string): Promise<void> {
    if ((await statsIfAny(lstat, file))?.isDirectory()) {
        await rename(file, `${file}.damaged-${randomUUID()}`)
    }
}

/** Replaces the list. Whoever calls this holds `sync.lock`. */
export async function saveArchived(layout: Place, id: string, hashes: ReadonlySet<ContentHash>): Promise<void> {
    const file = fileOf(layout, id)
    await mkdir(layout.archived, {recursive: true})
    await makeRoom(file)
    await saveHashes(file, hashes)
}

/** Whoever calls this holds `sync.lock`. */
export async function dropArchived(layout: Place, id: string): Promise<void> {
    const file = fileOf(layout, id)
    await makeRoom(file)
    await rm(file, {force: true})
}
