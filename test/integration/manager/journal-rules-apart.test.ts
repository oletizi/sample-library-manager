/**
 * Rules of one machine that were written in histories which did not know of each other. That happens when a machine is
 * put back from a backup and chooses its folders again before it gets back what it had sent.
 */
import {ManagerError} from "@/manager/errors"
import {partOf} from "@/manager/holding/part"
import {onlyHeld, Rules} from "@/manager/holding/rules"
import {serializeRules} from "@/manager/holding/rules-file"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, NONE, Station} from "./journal-lab"

const U = 'cccccccc-0000-4000-8000-000000000003'
const SAMPLE: SampleRecord = {id: U, path: 'u.wav', content: {hash: '1'.repeat(64), size: 10}, deleted: false}

const DRUMS = onlyHeld(['Drums'])
const BASS = onlyHeld(['Bass'])
const PADS = onlyHeld(['Pads'])

let lab: JournalLab
let base: Station
/** The machine whose rules are written. Each history of its own is on a station of its own. */
let machine: string
let file: string

beforeAll(async () => {
    lab = await createJournalLab()
    base = await lab.station('base')
    machine = base.machine.id
    file = `holdings/${machine}`
})

afterAll(() => lab.cleanUp())

/** Writes the rules of the machine on a station. With `wanted`, the change gets an ID that this accepts. */
async function hold(station: Station, rules: Rules | null, wanted: (id: ChangeId) => boolean = () => true): Promise<ChangeId> {
    const head = await station.journal.head()
    for (let second = 0; second < 1000; second++) {
        station.clock.now = new Date(1_700_000_000_000 + second * 1000)
        const id = await station.journal.commit(head, {...station.meta(rules === null ? 'hold' : 'release'), machine},
            {records: [], conflicts: NONE, holdings: new Map([[machine, rules]])})
        if (wanted(id)) {
            return id
        }
        await station.git(['update-ref', 'refs/heads/main', head])
    }
    throw new Error('No change got an ID as wanted')
}

/** What a station has as the rules of the machine: the file in its journal, what was last written, and what the machine holds by that. */
async function rulesAt(station: Station) {
    const {records, holdings} = await station.shown()
    const {rules, isUnsettled} = await partOf(station.journal, machine, await station.journal.head(), records)
    return {file: holdings.get(machine), last: await station.journal.writtenRules(machine), rules, isUnsettled}
}

interface Written {
    readonly rules: Rules | null
    readonly id: ChangeId
}

/** The same where these were written side by side, which come to `held` together. */
function written(writes: readonly Written[], held: Rules = writes[0].rules ?? [], isUnsettled = writes.length > 1) {
    const last = [...writes].sort((x, y) => x.id > y.id ? -1 : 1).map(({rules, id}) => ({rules: rules ?? [], writtenBy: id}))
    return {file: last[0].rules.length === 0 ? undefined : last[0].rules, last, rules: held, isUnsettled}
}

async function pulled(one: Station, ...others: readonly Station[]): Promise<Station> {
    const station = await lab.station('merging', one)
    for (const other of others) {
        await station.pull(other)
    }
    return station
}

async function refusal(work: Promise<unknown>): Promise<ManagerError> {
    const error = await work.then(() => null, (e: unknown) => e)
    if (!(error instanceof ManagerError)) {
        throw new Error(`Not refused: ${error}`)
    }
    return error
}

/** Makes a merge of two histories by hand, with this text as the rules of the machine. */
async function mergeWith(one: Station, other: Station, text: string | null): Promise<Station> {
    const station = await lab.station('by-hand', one)
    await station.commitRaw({[file]: text}, {mergedWith: await station.receive(other)})
    return station
}

it.each<[string, readonly (Rules | null)[], Rules, Rules]>([
    ['other rules', [DRUMS, BASS, PADS], onlyHeld(['Drums', 'Bass']), onlyHeld(['Drums', 'Bass', 'Pads'])],
    ['the same rules', [DRUMS, DRUMS, DRUMS], DRUMS, DRUMS], ['some removed', [null, BASS, null], [], []],
])('histories that wrote the rules of one machine apart: what any of them holds is held, and the file is that of the highest ID, in every order: %s',
    async (_, choices, heldByTwo, heldByAll) => {
        const start = await lab.station('start', base)
        await hold(start, PADS)
        const stations = await Promise.all(choices.map((_, n) => lab.station(`apart-${n}`, start)))
        const writes = await Promise.all(stations.map(async (station, n) => {
            const id = await hold(station, choices[n])
            // So that no two histories are the same even if the rules are.
            await station.change({...SAMPLE, id: `${n}ccccccc-0000-4000-8000-000000000003`, path: `${n}.wav`})
            return {id, rules: choices[n]}
        }))
        const [highest] = [...writes].sort((x, y) => x.id > y.id ? -1 : 1)
        const isUnsettled = new Set(choices).size > 1
        const [a, b, c] = stations

        const [ab, ba] = [await pulled(a, b), await pulled(b, a)]
        expect([await rulesAt(ab), await rulesAt(ba)]).toEqual(
            [ab, ba].map(() => written(writes.slice(0, 2), heldByTwo, isUnsettled)))

        const [ac, bc] = [await pulled(a, c), await pulled(b, c)]
        const ends = await Promise.all([
            pulled(ab, c), pulled(ba, c), pulled(c, ab), pulled(ac, b), pulled(b, ac), pulled(bc, a), pulled(a, bc),
            // Two that have merged the same histories merge again.
            pulled(ab, bc), pulled(bc, ac), pulled(ac, ab), pulled(ab, ba, c),
        ])
        for (const end of ends) {
            expect(await rulesAt(end)).toEqual(written(writes, heldByAll, isUnsettled))
            expect(await end.shown()).toEqual(await ends[0].shown())
        }
        expect(await ends[0].journal.problems()).toEqual([])

        // A write that knows of them all counts alone, however low its ID.
        const later = await hold(ends[0], BASS, id => id < highest.id)
        for (const end of [await pulled(ends[1], ends[0]), await pulled(a, ends[0]), await pulled(ends[0], bc)]) {
            expect(await rulesAt(end)).toEqual(written([{rules: BASS, id: later}]))
        }
    }, 120_000)

describe('one side has two writes and the other replaced the one with the higher ID', () => {
    let both: Station
    let one: Station
    /** The write that only the first side has. Once both are merged, the file is as this left it. */
    let left: Written
    let replacing: Written

    beforeAll(async () => {
        const [x, y] = [await lab.station('x', base), await lab.station('y', base)]
        const counted = await hold(y, BASS, id => id > '8')
        left = {rules: DRUMS, id: await hold(x, DRUMS, id => id < counted && id > '2')}
        both = await pulled(x, y)
        expect(await rulesAt(both)).toEqual(written([left, {rules: BASS, id: counted}], onlyHeld(['Drums', 'Bass'])))
        one = await lab.station('one', y)
        replacing = {rules: PADS, id: await hold(one, PADS, id => id < left.id)}
    })

    it('the merge has a file that neither side had, and is let in', async () => {
        for (const merged of [await pulled(both, one), await pulled(one, both)]) {
            const expected = written([left, replacing], onlyHeld(['Drums', 'Pads']))
            expect(expected.file).toEqual(DRUMS)
            expect(await rulesAt(merged)).toEqual(expected)
            const receiver = await lab.station('receiver', base)
            expect((await receiver.pull(merged)).result).toBe('forwarded')
            expect(await receiver.receiveOverSsh(merged)).toBe(await merged.journal.head())
            expect(await rulesAt(receiver)).toEqual(expected)
        }
    })

    it.each<[string, Rules | null]>([['of the first', BASS], ['of the second', PADS], ['of nobody', null]])(
        'a received merge with the rules %s is refused', async (_, rules) => {
            const text = rules && serializeRules(rules)
            for (const [mine, theirs] of [[both, one], [one, both]]) {
                expect(await refusal(base.receive(await mergeWith(mine, theirs, text)))).toMatchObject(
                    {code: 'JOURNAL_REFUSED', details: [machine], message: expect.stringContaining('last written')})
            }
        })
})

it('a received merge with the text of a write that has not the highest ID is refused', async () => {
    const start = await lab.station('start', base)
    await hold(start, PADS)
    const [x, y] = [await lab.station('x', start), await lab.station('y', start)]
    const low = await hold(x, DRUMS)
    await hold(y, null, id => id > low)
    await y.commitRaw({[journalFile(U)]: serializeRecord(SAMPLE)})
    const [right, wrong] = [await mergeWith(y, x, null), await mergeWith(y, x, serializeRules(DRUMS))]
    expect(await base.receive(right)).toBe(await right.journal.head())
    expect(await refusal(base.receive(wrong))).toMatchObject(
        {code: 'JOURNAL_REFUSED', details: [machine], message: expect.stringContaining('last written')})
})
