import {Change, ChangeId} from "@/manager/types"

/**
 * A change and all that it was made after, as far as these are among the given ones; nothing if the change itself is
 * not. Only the parents tell this: times come from clocks that may be wrong, and machines' changes lie side by side.
 */
export function historyIn(changes: readonly Change[], change: ChangeId): ReadonlySet<ChangeId> {
    const parentsOf = new Map(changes.map(({id, parents}) => [id, parents]))
    const found = new Set<ChangeId>()
    const queue = [change]
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        const parents = parentsOf.get(id)
        if (parents !== undefined && !found.has(id)) {
            found.add(id)
            queue.push(...parents)
        }
    }
    return found
}
