/** The commands that are named instead of an undo, on random rules: none is refused, and they lead to what was held before. */
import {partWith} from "@/manager/holding/part"
import {rulesAfter} from "@/manager/holding/planner"
import {stepsBetween} from "@/manager/holding/reversal"
import {onlyHeld, isHeld, Rules, withHeld} from "@/manager/holding/rules"
import {SampleRecord} from "@/manager/types"
import {generator, pick, Random} from "../merge/random-library"
import {sample} from "../plan-fixtures"

const LISTS = 3000
const some = <T>(random: Random, most: number, make: () => T): T[] => Array.from({length: random(most + 1)}, make)
const randomFolder = (random: Random): string => Array.from({length: 1 + random(3)}, () => pick(random, ['A', 'B', 'c'])).join('/')

function randomRules(random: Random): Rules {
    return some(random, 4, () => randomFolder(random)).reduce<Rules>(
        (rules, folder) => withHeld(rules, [folder], random(2) === 0), random(3) === 0 ? onlyHeld([randomFolder(random)]) : [])
}

it(`${LISTS} random lists`, () => {
    const seen = {several: 0, leftOut: 0}
    for (let seed = 1; seed <= LISTS; seed++) {
        const random = generator(seed)
        const live = some(random, 4, () => `${randomFolder(random)}/${random(100)}.wav`)
        const records = new Map(live.map((path, n): [string, SampleRecord] => [String(n), sample(n, path)]))
        const before = randomRules(random)
        const after = randomRules(random)
        const {steps, leftOut} = stepsBetween(after, before, after, records)
        let rules = after
        for (const {kind, folders} of steps) {
            const operation = kind === 'hold' ? {kind, folders, only: false} : {kind, folders}
            // Throws if the command would be refused.
            rules = rulesAfter(operation, {records, part: partWith(rules), isArchive: false, folder: '/lib'}).rules
        }
        expect([seed, live.map(path => isHeld(rules, path))]).toEqual([seed, live.map(path => isHeld(before, path))])
        seen.several += Number(steps.length > 1)
        seen.leftOut += Number(leftOut.length > 0)
        if (leftOut.length === 0) {
            expect([seed, rules.map(({folder, held}) => [folder.toLowerCase(), held])])
                .toEqual([seed, before.map(({folder, held}) => [folder.toLowerCase(), held])])
        }
    }
    expect(seen.several).toBeGreaterThan(100)
    expect(seen.leftOut).toBeGreaterThan(100)
})
