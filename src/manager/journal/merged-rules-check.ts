import {ManagerError} from "@/manager/errors"
import {differingFromSecond, LoggedChange, Parents} from "@/manager/journal/altered-files"
import {HOLDINGS, isIn, machineOf, readObjects} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {lastWritesUpTo} from "@/manager/journal/written-rules"
import {ChangeId} from "@/manager/types"

/** The machines whose rules a merge has otherwise than its first parent, and otherwise than its second. */
type Differing = readonly [first: ReadonlySet<string>, second: ReadonlySet<string>]

/** Rules of a machine that a merge must have as this change left them, though neither of its parents has them so. */
interface Hidden {
    readonly merge: ChangeId
    readonly machine: string
    readonly write: ChangeId
}

async function differingRules(git: Git, merges: readonly LoggedChange[]): Promise<ReadonlyMap<ChangeId, Differing>> {
    const found = new Map(merges.map(({id, files}) => [id, [
        new Set([...files.keys()].filter(file => isIn(HOLDINGS, file)).map(machineOf)), new Set<string>(),
    ] as const]))
    for (const {merge, entry} of await differingFromSecond(git, merges, HOLDINGS.folder)) {
        found.get(merge.id)?.[1].add(machineOf(entry.file))
    }
    return found
}

function wrongRules(merge: ChangeId, machine: string): ManagerError {
    return new ManagerError('BAD_RECORD',
        `The merge ${merge} does not have the rules of the machine ${machine} as they were last written`, [machine])
}

async function checkHidden(git: Git, hidden: readonly Hidden[]): Promise<void> {
    const wanted = hidden.flatMap(({merge, machine, write}) => {
        const file = HOLDINGS.fileOf(machine)
        return [merge, write].map(change => ({merge, machine, file, mode: '100644', oid: `${change}:${file}`}))
    })
    const read = [...await readObjects(git, wanted)]
    for (let at = 0; at < read.length; at += 2) {
        const [{merge, machine}, merged] = read[at]
        const [, written] = read[at + 1]
        // There is no file if the change removed it.
        if (merged === null || written === null ? merged !== written : !merged.equals(written)) {
            throw wrongRules(merge, machine)
        }
    }
}

/**
 * Refuses a merge that has the rules of a machine otherwise than the change left them that counts in its history. Which
 * one that is is told by the changes, and not by the rules, as they can have been set back to what they were. `history`
 * is all that `head` leads to.
 */
export async function checkMergedRules(git: Git, changes: readonly LoggedChange[], head: ChangeId, history: Parents): Promise<void> {
    const merges = changes.filter(({parents}) => parents.length === 2)
    if (merges.length === 0) {
        return
    }
    const differing = await differingRules(git, merges)
    const lastAt = await lastWritesUpTo(git, head, history)
    const hidden: Hidden[] = []
    for (const {id, parents} of merges) {
        const last = lastAt.get(id)
        const unlike = differing.get(id) ?? []
        for (const machine of new Set([...last?.keys() ?? [], ...unlike.flatMap(machines => [...machines])])) {
            const write = last?.get(machine)?.[0]
            // A side where the same change counts has the rules as they are to be; so do both if there never was one.
            const alike = [0, 1].filter(side => lastAt.get(parents[side])?.get(machine)?.[0] === write)
            if (alike.some(side => unlike[side]?.has(machine))) {
                throw wrongRules(id, machine)
            }
            if (alike.length === 0 && write !== undefined) {
                hidden.push({merge: id, machine, write})
            }
        }
    }
    await checkHidden(git, hidden)
}
