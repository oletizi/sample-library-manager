import {followMoves} from "@/manager/holding/follow"
import {heldByAny, isHeld, onlyHeld, Rules, withHeld} from "@/manager/holding/rules"
import {parseRules, serializeRules} from "@/manager/holding/rules-file"
import {isUnder, pathKey, rebase} from "@/manager/paths"
import {generator, pick, Random} from "../merge/random-library"

const LISTS = 2000
const NAMES = ['A', 'a', 'B', 'C', 'd']

function randomFolder(random: Random): string {
    return Array.from({length: 1 + random(3)}, () => pick(random, NAMES)).join('/')
}

function some<T>(random: Random, most: number, make: () => T): T[] {
    return Array.from({length: random(most + 1)}, make)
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
    let rules = random(10) < 3 ? onlyHeld(some(random, 3, () => randomFolder(random))) : []
    expectNormalised(rules)
    for (let left = random(6); left > 0; left--) {
        const folders = random(20) === 0 ? [''] : [randomFolder(random), ...some(random, 1, () => randomFolder(random))]
        const held = random(2) === 0
        const before = rules
        rules = withHeld(before, folders, held)
        expectNormalised(rules)
        expect(live.map(path => isHeld(rules, path))).toEqual(live.map(path =>
            folders.some(folder => isUnder(path, folder)) ? held : isHeld(before, path)))
    }
    return rules
}

function checkList(random: Random): {followed: boolean; renamed: boolean} {
    const live = some(random, 12, () => `${randomFolder(random)}/${random(100)}.wav`)
    const rules = randomRules(random, live)

    const sets = [rules, ...some(random, 2, () => randomRules(random, live))]
    const together = heldByAny(sets)
    expectNormalised(together)
    expect(live.map(path => isHeld(together, path))).toEqual(live.map(path => sets.some(set => isHeld(set, path))))
    expect(heldByAny([...sets].reverse())).toEqual(together)

    const moves = some(random, 5, () => ({from: randomFolder(random), to: randomFolder(random)}))
        .filter(({from, to}) => !isUnder(to, from) || pathKey(to) === pathKey(from))
    const followed = followMoves(rules, moves, live)
    expectNormalised(followed)

    // One folder gets a name that nothing has, or its own in other letters.
    const from = randomFolder(random)
    const above = from.slice(0, from.lastIndexOf('/') + 1)
    const name = from.slice(above.length)
    const to = above + (random(5) === 0 ? pick(random, [name.toUpperCase(), name.toLowerCase()]) : 'New')
    const after = live.map(path => isUnder(path, from) ? rebase(path, from, to) : path)
    const renamed = followMoves(rules, [{from, to}], after)
    expectNormalised(renamed)
    expect(after.map(path => isHeld(renamed, path))).toEqual(live.map(path => isHeld(rules, path)))
    return {followed: serializeRules(followed) !== serializeRules(rules), renamed: serializeRules(renamed) !== serializeRules(rules)}
}

it(`${LISTS} random lists stay in their one form, and a new name for a folder changes nothing about what is held, and of several what any holds is held`, () => {
    let followed = 0
    let renamed = 0
    for (let seed = 1; seed <= LISTS; seed++) {
        try {
            const result = checkList(generator(seed))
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
