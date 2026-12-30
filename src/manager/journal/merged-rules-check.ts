import {ManagerError} from "@/manager/errors"
import {differingFromSecond, LoggedChange, Parents} from "@/manager/journal/altered-files"
import {HOLDINGS, isIn, machineOf} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {oldestFirst} from "@/manager/journal/order"
import {ruleWriters} from "@/manager/journal/written-rules"
import {twoComputers} from "@/manager/merge/merge-holdings"
import {ChangeId} from "@/manager/types"

/** A change that wrote the rules of a machine, with the one that did so before it. */
interface RulesWrite {
    readonly before: RulesWrite | undefined
}

/** The last write of each machine in the history of a change. */
type LastWrites = ReadonlyMap<string, RulesWrite>

/** Whether one is the other or was made after it. The writes of one machine follow one another. */
function includes(write: RulesWrite | undefined, other: RulesWrite | undefined): boolean {
    for (let at = write; at !== undefined; at = at.before) {
        if (at === other) {
            return true
        }
    }
    return other === undefined
}

/** The last writes in the history of a merge. Refuses two that were made apart. */
function lastOfBoth(ours: LastWrites, theirs: LastWrites): LastWrites {
    if (ours === theirs) {
        return ours
    }
    const last = new Map(ours)
    for (const [machine, write] of theirs) {
        const own = ours.get(machine)
        if (includes(write, own)) {
            last.set(machine, write)
        } else if (!includes(own, write)) {
            throw twoComputers(machine)
        }
    }
    return last
}

/** The machines whose rules a merge has otherwise than its first parent, and otherwise than its second. */
type Differing = readonly [first: ReadonlySet<string>, second: ReadonlySet<string>]

async function differingRules(git: Git, merges: readonly LoggedChange[]): Promise<ReadonlyMap<ChangeId, Differing>> {
    const found = new Map(merges.map(({id, files}) => [id, [
        new Set([...files.keys()].filter(file => isIn(HOLDINGS, file)).map(machineOf)), new Set<string>(),
    ] as const]))
    for (const {merge, entry} of await differingFromSecond(git, merges, HOLDINGS.folder)) {
        found.get(merge.id)?.[1].add(machineOf(entry.file))
    }
    return found
}

/**
 * Refuses a merge that has the rules of a machine otherwise than the last change of them left them, or that brings two
 * together which were made apart. Which side wrote rules since the histories parted is told by the changes, and not by
 * the rules, as they can have been set back to what they were. `history` is all that `head` leads to.
 */
export async function checkMergedRules(git: Git, changes: readonly LoggedChange[], head: ChangeId, history: Parents): Promise<void> {
    const merges = changes.filter(({parents}) => parents.length === 2)
    if (merges.length === 0) {
        return
    }
    const differing = await differingRules(git, merges)
    const writers = await ruleWriters(git, head)
    const none: LastWrites = new Map()
    const lastAt = new Map<ChangeId, LastWrites>()
    for (const id of oldestFirst(history)) {
        const [first = none, second] = (history.get(id) ?? []).map(parent => lastAt.get(parent) ?? none)
        const machine = writers.get(id)
        const last = second !== undefined ? lastOfBoth(first, second)
            : machine !== undefined ? new Map([...first, [machine, {before: first.get(machine)}]]) : first
        lastAt.set(id, last)
        for (const [n, side] of [first, second ?? none].entries()) {
            // A side that has the last write, or knows of none as little as the other, has the rules as they are to be.
            const wrong = [...differing.get(id)?.[n] ?? []].find(name => last.get(name) === side.get(name))
            if (wrong !== undefined) {
                throw new ManagerError('BAD_RECORD',
                    `The merge ${id} does not have the rules of the machine ${wrong} as they were last written`, [wrong])
            }
        }
    }
}
