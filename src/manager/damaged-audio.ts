/**
 * Stored audio that was found damaged on this machine: `damaged-audio`, a list of hashes. Its size does not tell, and nobody reads
 * the whole store to know. The list is only a hint: what is on it is read again before it counts as damaged.
 */
import {BlobStore} from "@/manager/blob-store"
import {mapLimited} from "@/manager/files"
import {loadHashes, saveHashes} from "@/manager/hash-list"
import {Layout} from "@/manager/layout"
import {ContentHash} from "@/manager/types"

type Place = Pick<Layout, 'damaged'>

const FILES_AT_ONCE = 8

const load = ({damaged: file}: Place): Promise<ReadonlySet<ContentHash>> => loadHashes(file,
    `Bad list of stored audio that is damaged: ${file}. Delete it; this makes a new one: sample-library check`)

/** Those whose stored copy is there and is damaged. Reads them. */
export async function damagedOf(store: Pick<BlobStore, 'condition'>, hashes: Iterable<ContentHash>): Promise<ReadonlySet<ContentHash>> {
    const asked = [...new Set(hashes)]
    const conditions = await mapLimited(asked, FILES_AT_ONCE, hash => store.condition(hash))
    return new Set(asked.filter((_, index) => conditions[index] === 'damaged'))
}

/** What was found damaged before, and still is. */
export async function knownDamage(layout: Place, store: Pick<BlobStore, 'condition'>): Promise<ReadonlySet<ContentHash>> {
    return damagedOf(store, await load(layout))
}

/** Adds what was found, and drops what is sound or gone by now. */
export async function noteDamage(layout: Place, store: Pick<BlobStore, 'condition'>, found: Iterable<ContentHash>): Promise<void> {
    const noted = await load(layout)
    const now = await damagedOf(store, [...noted, ...found])
    if (now.size !== noted.size || [...now].some(hash => !noted.has(hash))) {
        await saveHashes(layout.damaged, now)
    }
}

/** The same store for whoever goes by name and size: what is damaged counts as lacking there. The set may change later. */
export const withoutDamaged = (store: BlobStore, damaged: ReadonlySet<ContentHash>): BlobStore =>
    ({...store, holds: async content => !damaged.has(content.hash) && await store.holds(content)})
