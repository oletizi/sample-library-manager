import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {Rules} from "@/manager/holding/rules"
import {Side} from "@/manager/merge/merge"

/** What is wrong if the rules of one machine were written twice without either write knowing of the other. */
export function twoComputers(machine: string): ManagerError {
    return new ManagerError('BAD_RECORD', `Two computers use the machine ID ${machine}: each has chosen the folders of that `
        + 'machine without knowing of the other', [machine])
}

function contradiction(machine: string, problem: string): ManagerError {
    return new ManagerError('BAD_RECORD',
        `The two sides of the merge disagree about the folders of the machine ${machine}: ${problem}`, [machine])
}

/**
 * The rules of every machine once both sides are merged. Each machine writes only its own, so at most one side has
 * written them since the histories parted, and they are as on that side.
 */
export function mergeHoldings(ours: Side, theirs: Side): ReadonlyMap<string, Rules> {
    for (const {shown, holdings} of [ours, theirs]) {
        for (const [machine, rules] of holdings) {
            if (!isDeepStrictEqual(shown.holdings.get(machine) ?? null, rules)) {
                throw contradiction(machine, 'one does not have what it is said to have written')
            }
        }
    }
    const merged = new Map<string, Rules>()
    for (const machine of new Set([...ours.holdings.keys(), ...ours.shown.holdings.keys(), ...theirs.shown.holdings.keys()])) {
        const [mine, others] = [ours.shown.holdings.get(machine), theirs.shown.holdings.get(machine)]
        const isOurs = ours.holdings.has(machine)
        const isTheirs = theirs.holdings.has(machine)
        if (isOurs && isTheirs) {
            throw twoComputers(machine)
        }
        if (!isOurs && !isTheirs && !isDeepStrictEqual(mine, others)) {
            throw contradiction(machine, 'they differ, but neither is said to have written them')
        }
        const rules = isTheirs ? others : mine
        if (rules !== undefined) {
            merged.set(machine, rules)
        }
    }
    return merged
}
