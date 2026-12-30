import {isDeepStrictEqual} from "node:util"
import {Rules} from "@/manager/holding/rules"
import {Journal} from "@/manager/journal/git-journal"
import {mergeSides} from "@/manager/merge/merge"
import {ConflictEntry, Shown, ShownDelta} from "@/manager/merge/types"
import {ChangeId, ChangeMeta, SampleId, SampleRecord} from "@/manager/types"

export interface MergedHistory {
    readonly head: ChangeId
    readonly result: 'nothing-new' | 'forwarded' | 'merged'
}

/** What turns our library into the merged one. The records that this lacks are of copies no longer shown. */
function deltaTo(ours: Shown, merged: Shown): ShownDelta {
    const conflicts = new Map<SampleId, ConflictEntry | null>()
    for (const [id, entry] of merged.conflicts) {
        if (!isDeepStrictEqual(ours.conflicts.get(id), entry)) {
            conflicts.set(id, entry)
        }
    }
    for (const id of ours.conflicts.keys()) {
        if (!merged.conflicts.has(id)) {
            conflicts.set(id, null)
        }
    }
    const holdings = new Map<string, Rules | null>()
    for (const machine of new Set([...ours.holdings.keys(), ...merged.holdings.keys()])) {
        const rules = merged.holdings.get(machine) ?? null
        if (!isDeepStrictEqual(ours.holdings.get(machine) ?? null, rules)) {
            holdings.set(machine, rules)
        }
    }
    return {
        records: [...merged.records.values()].filter(record => !isDeepStrictEqual(ours.records.get(record.id), record)),
        conflicts,
        holdings,
        dropped: [...ours.records.keys()].filter(id => !merged.records.has(id)),
    }
}

/**
 * What the library will hold once two histories are merged, each of which is our own or was received. Alters nothing, and
 * rejects as the merge would if one of them is bad.
 */
export async function foreseeMerge(journal: Journal, one: ChangeId, other: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
    if (await journal.contains(one, other)) {
        return journal.recordsOf(one)
    }
    if (await journal.contains(other, one)) {
        return journal.recordsOf(other)
    }
    return mergeSides(await journal.side(one, other), await journal.side(other, one)).records
}

/**
 * Brings the changes that `other` leads to, which the journal must have received, into the journal's own history.
 * A change is made only if both have some that the other lacks. If our head moves meanwhile, nothing is altered.
 */
export async function mergeHistory(journal: Journal, other: ChangeId, meta: ChangeMeta): Promise<MergedHistory> {
    const head = await journal.head()
    if (await journal.contains(head, other)) {
        return {head, result: 'nothing-new'}
    }
    if (await journal.contains(other, head)) {
        await journal.moveTo(head, other)
        return {head: other, result: 'forwarded'}
    }
    const ours = await journal.side(head, other)
    const theirs = await journal.side(other, head)
    const changed = deltaTo(ours.shown, mergeSides(ours, theirs))
    return {head: await journal.commit(head, meta, changed, other), result: 'merged'}
}
