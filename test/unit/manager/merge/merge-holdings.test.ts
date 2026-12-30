import {onlyHeld} from "@/manager/holding/rules"
import {mergeSides, Side} from "@/manager/merge/merge"
import {EMPTY, startHistory} from "./merge-fixtures"

const [ONE, TWO] = ['machine-1', 'machine-2']
const DRUMS = onlyHeld(['Drums'])
const BASS = onlyHeld(['Bass'])

// `merge` always merges both ways round, and compares the results with each other and with the whole history.
const {hold, merge, sideOf} = startHistory()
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
    expect(sideOf(hold(a, ONE, DRUMS), b).holdings).toEqual(new Map([[ONE, DRUMS]]))
    expect(merge(hold(a, ONE, DRUMS), b).shown.holdings).toEqual(new Map([[ONE, DRUMS], [TWO, DRUMS]]))
    expect(merge(a, hold(b, TWO, null)).shown.holdings).toEqual(new Map([[ONE, BASS]]))
})

it('refuses rules of one machine that both sides wrote, whatever they are', () => {
    const others = [DRUMS, BASS, null].map(rules => hold(start, ONE, rules))
    for (const a of others) {
        for (const b of others.filter(other => other !== a)) {
            expectRefused(sideOf(a, b), sideOf(b, a), ONE, 'Two computers use the machine ID machine-1')
        }
    }
    const [a, b] = [hold(start, ONE, BASS), hold(start, ONE, BASS)]
    expectRefused(sideOf(a, b), sideOf(b, a), ONE, 'Two computers')
})

it('refuses sides that contradict what they are said to have written', () => {
    const [a, b] = [hold(start, ONE, BASS), hold(start, TWO, DRUMS)]
    expectRefused({...sideOf(a, b), holdings: new Map()}, sideOf(b, a), ONE, 'neither is said to have written them')
    expectRefused({...sideOf(a, b), holdings: new Map([[ONE, DRUMS]])}, sideOf(b, a), ONE, 'said to have written')
    expectRefused({...sideOf(a, b), holdings: new Map([[ONE, null]])}, sideOf(b, a), ONE, 'said to have written')
})
