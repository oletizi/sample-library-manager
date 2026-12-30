import {followMoves} from "@/manager/holding/follow"
import {isHeld, onlyHeld, Rules, withHeld} from "@/manager/holding/rules"
import {parseRules, serializeRules} from "@/manager/holding/rules-file"
import {isUnder, pathKey, rebase} from "@/manager/paths"
import {createRandom, Random} from "../../../integration/manager/random"

const LISTS = 2000
const NAMES = ['A', 'a', 'B', 'C', 'd']

function randomFolder(random: Random): string {
    return Array.from({length: 1 + random.below(3)}, () => random.pick(NAMES)).join('/')
}

function some<T>(random: Random, most: number, make: () => T): T[] {
    return Array.from({length: random.below(most + 1)}, make)
}

function expectNormalised(rules: Rules): void {
    const folders = rules.map(rule => rule.folder)
    expect(folders).toEqual([...folders].sort())
    expect(new Set(folders.map(pathKey)).size).toBe(folders.length)
    for (const rule of rules) {
        expect(isHeld(rules.filter(other => other !== rule), rule.folder)).toBe(!rule.held)
    }
    if (rules.length > 0) {
        expect(parseRules('m', serializeRules(rules))).toEqual(rules)
    }
}

/** Types some commands, and checks after each what it did to every path. */
function randomRules(random: Random, live: readonly string[]): Rules {
    let rules = random.chance(0.3) ? onlyHeld(some(random, 3, () => randomFolder(random))) : []
    expectNormalised(rules)
    for (let left = random.below(6); left > 0; left--) {
        const folders = random.chance(0.05) ? [''] : [randomFolder(random), ...some(random, 1, () => randomFolder(random))]
        const held = random.chance(0.5)
        const before = rules
        rules = withHeld(before, folders, held)
        expectNormalised(rules)
        expect(live.map(path => isHeld(rules, path))).toEqual(live.map(path =>
            folders.some(folder => isUnder(path, folder)) ? held : isHeld(before, path)))
    }
    return rules
}

function checkList(random: Random): {followed: boolean; renamed: boolean} {
    const live = some(random, 12, () => `${randomFolder(random)}/${random.below(100)}.wav`)
    const rules = randomRules(random, live)

    const moves = some(random, 5, () => ({from: randomFolder(random), to: randomFolder(random)}))
        .filter(({from, to}) => !isUnder(to, from) || pathKey(to) === pathKey(from))
    const followed = followMoves(rules, moves, live)
    expectNormalised(followed)

    // One folder gets a name that nothing has, or its own in other letters.
    const from = randomFolder(random)
    const above = from.slice(0, from.lastIndexOf('/') + 1)
    const name = from.slice(above.length)
    const to = above + (random.chance(0.2) ? random.pick([name.toUpperCase(), name.toLowerCase()]) : 'New')
    const after = live.map(path => isUnder(path, from) ? rebase(path, from, to) : path)
    const renamed = followMoves(rules, [{from, to}], after)
    expectNormalised(renamed)
    expect(after.map(path => isHeld(renamed, path))).toEqual(live.map(path => isHeld(rules, path)))
    return {followed: serializeRules(followed) !== serializeRules(rules), renamed: serializeRules(renamed) !== serializeRules(rules)}
}

it(`${LISTS} random lists stay in their one form, and a new name for a folder changes nothing about what is held`, () => {
    let followed = 0
    let renamed = 0
    for (let seed = 1; seed <= LISTS; seed++) {
        try {
            const result = checkList(createRandom(seed))
            followed += Number(result.followed)
            renamed += Number(result.renamed)
        } catch (e) {
            throw new Error(`Seed ${seed}: ${e instanceof Error ? e.stack : String(e)}`)
        }
    }
    // Otherwise the lists would be too tame to show anything.
    expect(followed).toBeGreaterThan(LISTS / 10)
    expect(renamed).toBeGreaterThan(LISTS / 20)
})
