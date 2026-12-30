import {onlyHeld, Rules} from "@/manager/holding/rules"
import {mergeSides, Side} from "@/manager/merge/merge"
import {EMPTY, startHistory, State} from "./merge-fixtures"

const [ONE, TWO] = ['machine-1', 'machine-2']
const DRUMS = onlyHeld(['Drums'])
const BASS = onlyHeld(['Bass'])

// `merge` always merges both ways round, and compares the results with each other and with the whole history.
const {hold, merge, record, sideOf} = startHistory()
const start = hold(EMPTY, ONE, DRUMS)

function expectRefused(ours: Side, theirs: Side, machine: string, message: string): void {
    for (const [x, y] of [[ours, theirs], [theirs, ours]]) {
        expect(() => mergeSides(x, y)).toThrow(
            expect.objectContaining({code: 'BAD_RECORD', details: [machine], message: expect.stringContaining(message)}))
    }
}

it('takes the rules of each machine from the side that wrote them, also where that removed them', () => {
    const [a, b] = [hold(start, ONE, BASS), hold(start, TWO, DRUMS)]
    expect(merge(a, b).shown.holdings).toEqual(new Map([[ONE, BASS], [TWO, DRUMS]]))
    expect(merge(hold(start, ONE, null), b).shown.holdings).toEqual(new Map([[TWO, DRUMS]]))
    // Set back to what they were, or removed again, they are written all the same.
    expect(sideOf(hold(a, ONE, DRUMS), b).holdings.get(ONE)).toEqual([{change: expect.any(String), rules: DRUMS}])
    expect(merge(hold(a, ONE, DRUMS), b).shown.holdings).toEqual(new Map([[ONE, DRUMS], [TWO, DRUMS]]))
    expect(merge(a, hold(b, TWO, null)).shown.holdings).toEqual(new Map([[ONE, BASS]]))
})

/** A write of the first machine under an ID that begins with this digit. */
const write = (state: State, digit: string, rules: Rules | null): State =>
    record(state, {records: [], conflicts: new Map(), holdings: new Map([[ONE, rules]])}, digit.repeat(40))

it('of the rules that one machine wrote on both sides, takes those of the change with the highest ID', () => {
    const [low, middle, high] = [write(start, '4', DRUMS), write(start, '5', BASS), write(start, '6', null)]
    expect(merge(low, middle).shown.holdings).toEqual(new Map([[ONE, BASS]]))
    const [one, other] = [merge(merge(low, middle), high), merge(low, merge(high, middle))]
    expect([one.shown.holdings, other.shown.holdings]).toEqual([new Map(), new Map()])
    expect(merge(merge(low, high), merge(middle, high)).shown.holdings).toEqual(new Map())
    // One made after such a merge has replaced them all.
    const later = write(one, '1', DRUMS)
    expect(merge(later, merge(middle, high)).shown.holdings).toEqual(new Map([[ONE, DRUMS]]))
})

it('takes rules that neither side shows, where one side replaced those that had hidden them on the other', () => {
    const [hidden, shown] = [write(start, '7', DRUMS), write(start, '8', BASS)]
    const [a, b] = [merge(hidden, shown), write(shown, '3', null)]
    expect([a.shown.holdings, b.shown.holdings]).toEqual([new Map([[ONE, BASS]]), new Map()])
    expect(merge(a, b).shown.holdings).toEqual(new Map([[ONE, DRUMS]]))
})

it('takes rules that both sides had before they parted, once each has replaced those that had hidden them on the other', () => {
    const before = write(start, 'c', DRUMS)
    const [one, other] = [write(start, 'd', BASS), write(start, 'e', null)]
    const [a, b] = [merge(merge(before, one), write(other, '0', null)), merge(merge(before, other), write(one, '2', BASS))]
    expect([a.shown.holdings, b.shown.holdings]).toEqual([new Map([[ONE, BASS]]), new Map()])
    expect(merge(a, b).shown.holdings).toEqual(new Map([[ONE, DRUMS]]))
})

it('refuses sides that contradict what they are said to have written', () => {
    const [a, b] = [write(start, '9', BASS), hold(start, TWO, DRUMS)]
    const saying = (...writes: readonly (readonly [string, Rules | null])[]): Side =>
        ({...sideOf(a, b), holdings: new Map([[ONE, writes.map(([digit, rules]) => ({change: digit.repeat(40), rules}))]])})
    const notShown = 'does not have what it is said to have written'
    expectRefused({...sideOf(a, b), holdings: new Map()}, sideOf(b, a), ONE, notShown)
    expectRefused(saying(['9', DRUMS]), sideOf(b, a), ONE, notShown)
    expectRefused(saying(['9', null]), sideOf(b, a), ONE, notShown)
    expectRefused(saying(['a', BASS]), sideOf(b, a), ONE, 'has older ones that the other lacks')
    const [change] = [...start.seen]
    expectRefused(sideOf(start, a), {...sideOf(b, a), shown: a.shown, holdings: new Map([[ONE, [{change, rules: BASS}]]])}, ONE,
        `different ones for the change ${change}`)
})
