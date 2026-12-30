import {Parents} from "@/manager/journal/altered-files"
import {ChangeId} from "@/manager/types"

/** Puts an ID into a list that is sorted with the lowest last. */
function insert(ids: ChangeId[], id: ChangeId): void {
    let [from, to] = [0, ids.length]
    while (from < to) {
        const middle = (from + to) >> 1
        if (ids[middle] > id) {
            from = middle + 1
        } else {
            to = middle
        }
    }
    ids.splice(from, 0, id)
}

/**
 * These changes, each after those of them that it was made after, and of several that could come next always the one with
 * the lowest ID. A later change is never one that an earlier one was made after, so two changes keep their order
 * however many arrive.
 */
export function oldestFirst(changes: Parents): readonly ChangeId[] {
    const next = new Map<ChangeId, ChangeId[]>()
    const waitingFor = new Map<ChangeId, number>()
    const ready: ChangeId[] = []
    for (const [id, parents] of changes) {
        const before = [...new Set(parents)].filter(parent => changes.has(parent))
        for (const parent of before) {
            const after = next.get(parent) ?? []
            next.set(parent, after)
            after.push(id)
        }
        waitingFor.set(id, before.length)
        if (before.length === 0) {
            insert(ready, id)
        }
    }
    const sorted: ChangeId[] = []
    for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
        sorted.push(id)
        for (const after of next.get(id) ?? []) {
            const left = (waitingFor.get(after) ?? 0) - 1
            waitingFor.set(after, left)
            if (left === 0) {
                insert(ready, after)
            }
        }
    }
    return sorted
}
