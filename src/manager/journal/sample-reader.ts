import {CONFLICTS, Entry, Kind, readEntry, readObjects, RECORDS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {Shown} from "@/manager/merge/types"
import {ChangeId, SampleId} from "@/manager/types"

/** A sample as it was after a change. */
export interface SampleAt {
    readonly id: SampleId
    readonly at: ChangeId
}

/** Gives the record and the entry that a change has of a sample, each if there is one. */
export type SampleReader = (sample: SampleAt) => Shown

/** The file of a sample in a change's own tree, which may turn out not to be there. */
export function lookedUp(kind: Kind<unknown>, {id, at}: SampleAt): Entry {
    const file = kind.fileOf(id)
    return {file, mode: '100644', oid: `${at}:${file}`}
}

/** Reads some samples with one git process. The IDs must be known to be IDs, as git is asked for names made of them. */
export async function readSamples(git: Git, samples: readonly SampleAt[]): Promise<SampleReader> {
    const wanted = new Map<string, Entry>()
    for (const sample of samples) {
        for (const entry of [lookedUp(RECORDS, sample), lookedUp(CONFLICTS, sample)]) {
            wanted.set(entry.oid, entry)
        }
    }
    const texts = new Map<string, Buffer | null>()
    for (const [{oid}, bytes] of await readObjects(git, [...wanted.values()])) {
        texts.set(oid, bytes)
    }

    function parsed<T>(kind: Kind<T>, sample: SampleAt): ReadonlyMap<SampleId, T> {
        const entry = lookedUp(kind, sample)
        const bytes = texts.get(entry.oid)
        if (bytes === undefined) {
            throw new Error(`${entry.oid} was not asked for`)
        }
        return bytes === null ? new Map() : new Map([[sample.id, readEntry(kind, entry, bytes)]])
    }

    return sample => ({records: parsed(RECORDS, sample), conflicts: parsed(CONFLICTS, sample)})
}
