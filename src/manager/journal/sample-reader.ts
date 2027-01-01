import {CONFLICTS, Entry, Kind, readEntry, readObjects, RECORDS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {ShownSamples} from "@/manager/merge/types"
import {ChangeId, SampleId} from "@/manager/types"

/** A sample as it was after a change. */
export interface SampleAt {
    readonly id: SampleId
    readonly at: ChangeId
}

/** Gives the record and the entry that a change has of a sample, each if there is one. */
export type SampleReader = (sample: SampleAt) => ShownSamples

/** The file of a sample in a change's own tree, which may turn out not to be there. */
export function lookedUp(kind: Kind<unknown>, {id, at}: SampleAt): Entry {
    const file = kind.fileOf(id)
    return {file, mode: '100644', oid: `${at}:${file}`}
}

/**
 * What git would find under names such as lookedUp gives: an object, another such name for the same, or null for nothing.
 * Asking for an object is much quicker than having git look up a name.
 */
export type KnownObjects = ReadonlyMap<string, string | null>

/** Reads some samples with one git process. The IDs must be known to be IDs, as git is asked for names made of them. */
export async function readSamples(git: Git, samples: readonly SampleAt[],
                                  known: KnownObjects = new Map()): Promise<SampleReader> {
    /** The entry by the quickest way there is to it, or null if it is known that there is none. */
    function find(kind: Kind<unknown>, sample: SampleAt): Entry | null {
        const entry = lookedUp(kind, sample)
        const oid = known.get(entry.oid)
        return oid === undefined ? entry : oid === null ? null : {...entry, oid}
    }

    const wanted = new Map<string, Entry>()
    for (const sample of samples) {
        for (const entry of [find(RECORDS, sample), find(CONFLICTS, sample)]) {
            if (entry !== null) {
                wanted.set(entry.oid, entry)
            }
        }
    }
    const texts = new Map<string, Buffer | null>()
    for (const [{oid}, bytes] of await readObjects(git, [...wanted.values()])) {
        texts.set(oid, bytes)
    }

    function parsed<T>(kind: Kind<T>, sample: SampleAt): ReadonlyMap<SampleId, T> {
        const entry = find(kind, sample)
        if (entry === null) {
            return new Map()
        }
        const bytes = texts.get(entry.oid)
        if (bytes === undefined) {
            throw new Error(`${entry.oid} was not asked for`)
        }
        return bytes === null ? new Map() : new Map([[sample.id, readEntry(kind, entry, bytes)]])
    }

    return sample => ({records: parsed(RECORDS, sample), conflicts: parsed(CONFLICTS, sample)})
}
