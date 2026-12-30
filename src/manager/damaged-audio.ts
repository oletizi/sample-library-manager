/**
 * Stored audio that was found damaged on this machine: `damaged-audio`, a list of hashes. Its size does not tell, and nobody reads
 * the whole store to know. The list is only a memory: what is on it is read again before it counts as damaged, and a list that cannot
 * be used stops nothing. It counts as empty then, and the owner is told.
 */
import {BlobStore} from "@/manager/blob-store"
import {mapLimited} from "@/manager/files"
import {loadHashes, NOT_A_LIST, reasonOf, saveHashes} from "@/manager/hash-list"
import {Layout} from "@/manager/layout"
import {ContentHash} from "@/manager/types"

type Place = Pick<Layout, 'damaged'>
type Reading = Pick<BlobStore, 'condition'>

export interface KnownDamage {
    readonly hashes: ReadonlySet<ContentHash>
    /** Why the list could not be used, and what to do; null if it could. */
    readonly trouble: string | null
}

const FILES_AT_ONCE = 8

const unread = (file: string, reason: string): string => `The list of stored audio that was found damaged could not be read: ${file} (${reason}).`

/** The list as it is, which is not read again. */
export async function loadDamage({damaged: file}: Place): Promise<KnownDamage> {
    try {
        return {hashes: await loadHashes(file, NOT_A_LIST), trouble: null}
    } catch (e) {
        return {
            hashes: new Set(),
            trouble: `${unread(file, reasonOf(e))} What was on it counts as sound for now. To find it again, and to make a new list, run: `
                + 'sample-library check',
        }
    }
}

/** Those whose stored copy is there and is damaged. Reads them. */
export async function damagedOf(store: Reading, hashes: Iterable<ContentHash>): Promise<ReadonlySet<ContentHash>> {
    const asked = [...new Set(hashes)]
    const conditions = await mapLimited(asked, FILES_AT_ONCE, hash => store.condition(hash))
    return new Set(asked.filter((_, index) => conditions[index] === 'damaged'))
}

/** What was found damaged before, and still is. */
export async function knownDamage(layout: Place, store: Reading): Promise<KnownDamage> {
    const {hashes, trouble} = await loadDamage(layout)
    return {hashes: await damagedOf(store, hashes), trouble}
}

/** Gives what to tell the owner if the list cannot be written. */
async function save({damaged: file}: Place, hashes: ReadonlySet<ContentHash>): Promise<string | null> {
    try {
        await saveHashes(file, hashes)
        return null
    } catch (e) {
        return `The list of stored audio that was found damaged could not be written: ${file} (${reasonOf(e)}). So the next sync does not know `
            + 'what was found now. See to it that a file can be written there, if need be by moving away what is there, and then run: '
            + 'sample-library check'
    }
}

/**
 * Adds what was found, and drops what is sound or gone by now. Gives what to tell the owner of the list, or null. Only `check` replaces
 * a list that cannot be used, as nothing else finds again what was on it.
 */
export async function noteDamage(layout: Place, store: Reading, found: Iterable<ContentHash>, {isCheck = false} = {}): Promise<string | null> {
    const before = await loadDamage(layout)
    const now = await damagedOf(store, [...before.hashes, ...found])
    // Reading that audio takes a while, and check and sync can run at the same time. What the other one has added meanwhile stays.
    const {hashes, trouble} = await loadDamage(layout)
    if (trouble !== null && !isCheck) {
        return trouble
    }
    const next = new Set([...now, ...[...hashes].filter(hash => !before.hashes.has(hash))])
    if (trouble === null && next.size === hashes.size && [...next].every(hash => hashes.has(hash))) {
        return null
    }
    const failed = await save(layout, next)
    return failed ?? (trouble === null ? null : `The list of stored audio that was found damaged could not be read, so it was made anew from `
        + `what this check has found: ${layout.damaged}`)
}

/**
 * Only adds what was just found damaged, and reads nothing: what is on the list is read again anyway before it counts. Gives what to tell
 * the owner of the list, or null. A list that cannot be used is left to `check`, as with `noteDamage`.
 */
export async function listDamaged(layout: Place, damaged: Iterable<ContentHash>): Promise<string | null> {
    const {hashes, trouble} = await loadDamage(layout)
    if (trouble !== null) {
        return trouble
    }
    const next = new Set([...hashes, ...damaged])
    return next.size === hashes.size ? null : save(layout, next)
}

/** The same store for whoever goes by name and size: what is damaged counts as lacking there. The set may change later. */
export const withoutDamaged = (store: BlobStore, damaged: ReadonlySet<ContentHash>): BlobStore =>
    ({...store, holds: async content => !damaged.has(content.hash) && await store.holds(content)})
