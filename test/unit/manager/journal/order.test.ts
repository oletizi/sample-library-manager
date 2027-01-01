import {createHash} from "node:crypto"
import {Parents} from "@/manager/journal/altered-files"
import {ancestryOf, oldestFirst} from "@/manager/journal/order"
import {generator, pick, shuffled} from "../merge/random-library"

const parents = (given: Record<string, readonly string[]>): Parents => new Map(Object.entries(given))

it('takes the lowest ID of those that are ready, and none before all that it was made after', () => {
    expect(oldestFirst(parents({}))).toEqual([])
    expect(oldestFirst(parents({c: ['z'], b: ['z'], a: ['c']}))).toEqual(['b', 'c', 'a'])
    expect(oldestFirst(parents({a: ['b', 'c'], c: ['d'], b: ['d'], d: []}))).toEqual(['d', 'b', 'c', 'a'])
    // A change that is not among them is no reason to wait.
    expect(oldestFirst(parents({b: ['x'], a: ['b', 'y']}))).toEqual(['b', 'a'])
})

it('keeps the order of what it had when more history arrives, whatever the order in which it is given', () => {
    let concurrent = 0
    for (let seed = 1; seed <= 300; seed++) {
        const random = generator(seed)
        const made: [string, readonly string[]][] = []
        for (let n = 0; n < 25; n++) {
            const id = createHash('sha1').update(`${seed} ${n}`).digest('hex')
            const before = made.length === 0 ? [] : Array.from({length: 1 + random(2)}, () => pick(random, made)[0])
            made.push([id, [...new Set(before)]])
        }
        const all = oldestFirst(new Map(shuffled(random, made)))
        expect([...all].sort()).toEqual(made.map(([id]) => id).sort())
        const place = new Map(all.map((id, n) => [id, n]))
        for (const [id, before] of made) {
            expect(before.every(other => (place.get(other) ?? NaN) < (place.get(id) ?? NaN))).toBe(true)
        }
        // Each change was made after earlier ones only, so what was there first is a history of its own.
        const earlier = made.slice(0, 1 + random(24))
        const ids = new Set(earlier.map(([id]) => id))
        const order = oldestFirst(new Map(shuffled(random, earlier)))
        expect(order).toEqual(all.filter(id => ids.has(id)))
        if (order.some((id, n) => id !== earlier[n][0])) concurrent++
    }
    expect(concurrent).toBeGreaterThan(200)
})

it('tells which changes were made after which', () => {
    const answers = new Map([[true, 0], [false, 0]])
    for (let seed = 1; seed <= 50; seed++) {
        const random = generator(seed)
        const made = new Map<string, readonly string[]>()
        /** Each change with all that it was made after, by the definition. */
        const before = new Map<string, ReadonlySet<string>>()
        for (let n = 0; n < 25; n++) {
            const id = createHash('sha1').update(`${seed} ${n}`).digest('hex')
            const from = n === 0 ? [] : Array.from({length: 1 + random(2)}, () => pick(random, [...made.keys()]))
            made.set(id, from)
            before.set(id, new Set(from.flatMap(parent => [parent, ...before.get(parent) ?? []])))
        }
        const isAfter = ancestryOf(new Map(shuffled(random, [...made])))
        for (const id of made.keys()) {
            for (const earlier of made.keys()) {
                const expected = before.get(id)?.has(earlier) === true
                expect(isAfter(id, earlier)).toBe(expected)
                answers.set(expected, (answers.get(expected) ?? 0) + 1)
            }
            expect(isAfter(id, 'f'.repeat(40))).toBe(false)
        }
    }
    expect(Math.min(...answers.values())).toBeGreaterThan(4000)
})
