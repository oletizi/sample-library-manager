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
 * Tells whether a change was made after another, both of this history. It looks no further back than the other can be,
 * and remembers what it found.
 */
export function ancestryOf(history: Parents): (id: ChangeId, earlier: ChangeId) => boolean {
    const found = new Map<string, boolean>()
    let depths: ReadonlyMap<ChangeId, number> | undefined

    /** For each change, the length of the longest way back to the first. */
    function depthsOf(): ReadonlyMap<ChangeId, number> {
        const all = new Map<ChangeId, number>()
        for (const id of oldestFirst(history)) {
            all.set(id, (history.get(id) ?? []).reduce((most, parent) => Math.max(most, (all.get(parent) ?? 0) + 1), 0))
        }
        return all
    }

    function look(id: ChangeId, earlier: ChangeId): boolean {
        depths ??= depthsOf()
        const depth = depths.get(earlier)
        if (depth === undefined) {
            return false
        }
        // What is added on the way is gone through as well.
        const reached = new Set([id])
        for (const at of reached) {
            for (const parent of history.get(at) ?? []) {
                if (parent === earlier) {
                    return true
                }
                if ((depths.get(parent) ?? 0) > depth) {
                    reached.add(parent)
                }
            }
        }
        return false
    }

    return (id, earlier) => {
        const key = `${id} ${earlier}`
        const known = found.get(key) ?? look(id, earlier)
        found.set(key, known)
        return known
    }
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
