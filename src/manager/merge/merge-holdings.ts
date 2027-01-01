import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {Rules} from "@/manager/holding/rules"
import {Side} from "@/manager/merge/merge"
import {RulesWrite} from "@/manager/merge/types"

function contradiction(machine: string, problem: string): ManagerError {
    return new ManagerError('BAD_RECORD',
        `The two sides of the merge disagree about the folders of the machine ${machine}: ${problem}`, [machine])
}

/** The rules that the file of the machine has: those of the change with the highest ID. Null if that holds everything, and so has no file. */
function inFile(writes: readonly RulesWrite[]): Rules | null {
    const [first, ...others] = writes
    return first === undefined ? null : others.reduce((a, b) => a.change > b.change ? a : b, first).rules
}

/** Those of a side's last writes that the other side has not replaced. */
function kept(machine: string, side: Side, other: Side): readonly RulesWrite[] {
    const others = other.holdings.get(machine) ?? []
    return (side.holdings.get(machine) ?? []).filter(write => {
        const same = others.find(({change}) => change === write.change)
        if (same !== undefined && !isDeepStrictEqual(same.rules, write.rules)) {
            throw contradiction(machine, `they have different ones for the change ${write.change}`)
        }
        if (same !== undefined || side.own.has(write.change)) {
            return true
        }
        if (!others.some(({change}) => other.own.has(change))) {
            throw contradiction(machine, 'one has older ones that the other lacks, but is not said to have replaced')
        }
        return false
    })
}

/**
 * The rules in the file of every machine once both sides are merged: of all writes that no other came after, those of the
 * change with the highest ID. That can be one that neither side had in the file, if one side had a higher one and the other
 * has replaced that. What the machine holds goes by all of these writes, and not by the file alone (holding/part.ts).
 */
export function mergeHoldings(ours: Side, theirs: Side): ReadonlyMap<string, Rules> {
    const machines = new Set([ours, theirs].flatMap(({shown, holdings}) => [...holdings.keys(), ...shown.holdings.keys()]))
    const merged = new Map<string, Rules>()
    for (const machine of machines) {
        for (const {shown, holdings} of [ours, theirs]) {
            if (!isDeepStrictEqual(shown.holdings.get(machine) ?? null, inFile(holdings.get(machine) ?? []))) {
                throw contradiction(machine, 'one does not have what it is said to have written')
            }
        }
        const rules = inFile([...kept(machine, ours, theirs), ...kept(machine, theirs, ours)])
        if (rules !== null) {
            merged.set(machine, rules)
        }
    }
    return merged
}
