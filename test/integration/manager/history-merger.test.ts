/** Merging the journals of several machines, on real git repositories. */
import {mergeHistory} from "@/manager/merge/history-merger"
import {openJournal} from "@/manager/journal/git-journal"
import {Field} from "@/manager/merge/types"
import {CommandRunner} from "@/manager/process"
import {ChangeId, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, NONE, runner, Station} from "./journal-lab"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'

function content(digit: string): Content {
    return {hash: digit.repeat(64), size: 10}
}

function sample(id: SampleId, path: LibraryPath, digit = '1', deleted = false): SampleRecord {
    return {id, path, content: content(digit), deleted}
}

let lab: JournalLab
let base: Station
/** The change that all three machines begin with. It adds S and T. */
let start: ChangeId
let a: Station
let b: Station
let c: Station

beforeAll(async () => {
    lab = await createJournalLab()
    base = await lab.station('base')
    start = await base.change(sample(S, 'k.wav'), sample(T, 't.wav'))
})

beforeEach(async () => {
    [a, b, c] = await Promise.all(['a', 'b', 'c'].map(name => lab.station(name, base)))
})

afterAll(() => lab.cleanUp())

function newestOf(fields: Partial<Record<Field, ChangeId>>): ReadonlyMap<string, ChangeId> {
    return new Map(Object.entries(fields))
}

it('does nothing when the other has nothing new', async () => {
    const mine = await a.change(sample(U, 'u.wav'))
    const count = (await a.journal.changes()).length
    // The other is at our head's parent, and then at our head.
    expect(await a.pull(b)).toEqual({head: mine, result: 'nothing-new'})
    await b.pull(a)
    expect(await a.pull(b)).toEqual({head: mine, result: 'nothing-new'})
    expect(await a.journal.head()).toBe(mine)
    expect(await a.journal.changes()).toHaveLength(count)
    expect(await a.journal.contains(mine, start)).toBe(true)
    expect(await a.journal.contains(start, mine)).toBe(false)
})

it('moves forward without a merge when only the other has changed', async () => {
    await b.change(sample(S, 'k.wav', '2'))
    const last = await b.change(sample(U, 'u.wav'))
    expect(await a.pull(b)).toEqual({head: last, result: 'forwarded'})
    expect(await a.journal.head()).toBe(last)
    expect(await a.shown()).toEqual(await b.shown())
    expect((await a.journal.changes()).every(({kind}) => kind !== 'merge')).toBe(true)
    expect(await a.journal.problems()).toEqual([])
})

it('merges two that have both changed; each then reaches the same records and entries', async () => {
    const mine = await a.change(sample(S, 'k.wav', '2'))
    const others = await b.change(sample(S, 'k.wav', '3'), sample(T, 'moved.wav'))
    const {head, result} = await a.pull(b)
    expect(result).toBe('merged')
    expect((await a.journal.changes())[0]).toMatchObject({id: head, kind: 'merge', parents: [mine, others]})
    const {records, conflicts} = await a.shown()
    expect(records.get(T)).toEqual(sample(T, 'moved.wav'))
    expect(records.size).toBe(3)                      // With the copy that keeps the other version.
    expect(conflicts.get(S)?.content?.map(({change}) => change)).toEqual([mine, others].sort())
    // Once by moving forward to that merge, and once by a merge of its own, the other way round.
    const apart = await lab.station('apart', base)
    await apart.pull(b)
    expect((await apart.pull(c)).result).toBe('nothing-new')
    await c.pull(a)
    expect(await c.shown()).toEqual({records, conflicts})
    await apart.change(sample(U, 'u.wav'))
    expect((await apart.pull(a)).result).toBe('merged')
    const all = await apart.shown()
    expect([all.records.size, all.conflicts]).toEqual([4, conflicts])
    expect(await b.pull(a)).toEqual({head, result: 'forwarded'})
    expect(await b.shown()).toEqual({records, conflicts})
    expect(await a.journal.problems()).toEqual([])
})

it('merges histories that have crossed: A into B while B into A, then again', async () => {
    const mine = await a.change(sample(S, 'k.wav', '2'))
    const others = await b.change(sample(S, 'k.wav', '3'))
    await a.receive(b)
    const [first, second] = [await a.pull(b), await b.journal.receive(c.dir, c.machine.id).then(async () => {
        // A's journal has moved on, so B takes A's change from C, which received it alone.
        await b.git(['fetch', '--quiet', a.dir, `${mine}:refs/machines/${a.machine.id}`])
        return mergeHistory(b.journal, mine, b.meta('merge'))
    })]
    expect([first.result, second.result]).toEqual(['merged', 'merged'])
    expect(first.head).not.toBe(second.head)
    expect(await a.shown()).toEqual(await b.shown())
    // Each goes on, and settles the conflict or edits once more.
    const settled = await a.settle(S)
    const edited = await b.change({...sample(S, 'k.wav', '4')})
    const third = await a.pull(b)
    expect(third.result).toBe('merged')
    const entry = (await a.shown()).conflicts.get(S)
    expect(entry?.content?.map(({change}) => change)).toEqual([settled, edited].sort())
    expect(entry?.content?.some(({change}) => change === mine || change === others)).toBe(false)
    expect(await b.pull(a)).toEqual({head: third.head, result: 'forwarded'})
    expect(await b.shown()).toEqual(await a.shown())
})

it('refuses to move when our head has moved meanwhile', async () => {
    await b.change(sample(T, 'moved.wav'))
    const received = await a.receive(b)
    const mine = await a.change(sample(U, 'u.wav'))
    await expect(a.journal.moveTo(start, received)).rejects.toMatchObject({code: 'STALE_PLAN'})
    expect(await a.journal.head()).toBe(mine)
    // Also when it moves after it was looked at: while a merge is made, and while it is moved forward.
    for (const step of ['fast-import', 'update-ref']) {
        const one = await lab.station(step, base)
        if (step === 'fast-import') {
            await one.change(sample(U, 'one.wav'))
        }
        await one.receive(b)
        let next = ''
        const racing: CommandRunner = {
            async run(command, args, options) {
                if (next === '' && args.includes(step)) {
                    next = 'being made'
                    next = await one.change(sample(U, 'two.wav'))
                }
                return runner.run(command, args, options)
            },
        }
        const journal = await openJournal(racing, one.dir, one.machine, () => new Date())
        await expect(mergeHistory(journal, received, one.meta('merge'))).rejects.toMatchObject({code: 'STALE_PLAN'})
        expect(await one.journal.head()).toBe(next)
        expect(await one.git(['for-each-ref', 'refs/tmp'])).toBe('')
    }
})

it('only moves forward', async () => {
    await b.change(sample(T, 'moved.wav'))
    const received = await a.receive(b)
    const mine = await a.change(sample(U, 'u.wav'))
    for (const head of [received, start]) {
        await expect(a.journal.moveTo(mine, head)).rejects.toMatchObject({code: 'BAD_RECORD'})
    }
    expect(await a.journal.head()).toBe(mine)
})

it('reads a conflict that was settled as shown, where the entry changes and the record does not', async () => {
    const mine = await a.change(sample(S, 'k.wav', '2'))
    const others = await b.change(sample(S, 'k.wav', '3'))
    const {head} = await a.pull(b)
    await c.pull(a)
    const before = await a.shown()
    const settled = await a.settle(S)
    // Only the entry of S was altered; that of its copy was too, which became a sample of its own.
    expect((await a.journal.deltas(settled))).toEqual([])
    const side = await a.journal.side(settled, head)
    const copy = [...before.conflicts.values()].find(({copyOf}) => copyOf === S)?.id ?? ''
    expect(side).toEqual({
        shown: await a.shown(), own: new Set([settled]),
        newest: new Map([
            [S, newestOf({content: settled, state: settled})],
            [copy, newestOf({path: settled, content: settled, state: settled})],
        ]),
    })
    // One that has the conflict and has changed something else does not bring it back.
    await c.change(sample(U, 'u.wav'))
    expect((await c.pull(a)).result).toBe('merged')
    expect((await c.shown()).conflicts.size).toBe(0)
    expect([mine, others]).not.toContain(settled)
})

it('reads the writes of samples that came in through an earlier merge', async () => {
    const edited = await b.change(sample(S, 'k.wav', '2'))
    const added = await b.change(sample(U, 'u.wav'))
    const moved = await a.change(sample(T, 'moved.wav'))
    const {head} = await a.pull(b)
    // The merge itself writes nothing, and is no change of its own.
    expect(await a.journal.side(head, start)).toEqual({
        shown: await a.shown(), own: new Set([edited, added, moved]),
        newest: new Map([
            [S, newestOf({content: edited, state: edited})],
            [T, newestOf({path: moved})],
            [U, newestOf({path: added, content: added, state: added})],
        ]),
    })
    // So another edit of S meets that one, not the merge.
    const rival = await c.change(sample(S, 'k.wav', '3'))
    await c.pull(a)
    expect((await c.shown()).conflicts.get(S)?.content?.map(({change}) => change)).toEqual([edited, rival].sort())
})

it('takes the newest of two edits, though the clocks say otherwise and merges lie between', async () => {
    const at = (station: Station, seconds: number) => void (station.clock.now = new Date(seconds * 1000))
    // B edits by a clock far ahead. A gets that, and edits by a clock far behind. C edits something else.
    at(b, 2_000_000_000)
    const first = await b.change(sample(S, 'k.wav', '2'))
    at(a, 1000)
    await a.pull(b)
    const second = await a.change(sample(S, 'k.wav', '3'))
    at(c, 2_100_000_000)
    await c.pull(b)
    await c.change(sample(T, 'moved.wav'))
    await c.pull(a)
    const side = await c.journal.side(await c.journal.head(), start)
    expect(side.newest.get(S)).toEqual(newestOf({content: second, state: second}))
    expect(side.own.has(first)).toBe(true)
    // A third machine edited S too: its version meets the second edit, not the first.
    const d = await lab.station('d', base)
    const rival = await d.change(sample(S, 'k.wav', '4'))
    await d.pull(c)
    expect((await d.shown()).conflicts.get(S)?.content?.map(({change}) => change)).toEqual([second, rival].sort())
})

it('knows what both have, though the clock of one stood still for many changes', async () => {
    // Git by itself gives up looking for what both have after a few changes with an older date than the rest.
    const mine = await a.change(sample(S, 'k.wav', '2'))
    b.clock.now = new Date(0)
    const theirs: ChangeId[] = []
    for (let n = 0; n < 9; n++) {
        theirs.push(await b.change(sample(T, `${n}.wav`)))
    }
    const received = await a.receive(b)
    expect((await a.git(['rev-list', mine, '--not', received])).split('\n').length).toBeGreaterThan(1)
    expect((await a.journal.side(mine, received)).own).toEqual(new Set([mine]))
    expect((await a.journal.side(received, mine)).own).toEqual(new Set(theirs))
    expect(await a.journal.contains(received, start)).toBe(true)
    await a.pull(b)
    expect((await a.shown()).records).toEqual(new Map([[S, sample(S, 'k.wav', '2')], [T, sample(T, '8.wav')]]))
})

describe('what a change removes', () => {
    it('drops the record of a copy that the merge no longer shows, with its entry', async () => {
        await a.change(sample(S, 'k.wav', '2'))
        await b.change(sample(S, 'k.wav', '3'))
        await a.pull(b)
        const copy = [...(await a.shown()).conflicts.values()].find(({copyOf}) => copyOf === S)?.id ?? ''
        // B edits again without having seen the conflict: that replaces the version that the copy holds.
        const again = await b.change(sample(S, 'k.wav', '4'))
        const {head} = await a.pull(b)
        expect(await a.journal.deltas(head)).toContainEqual({before: expect.objectContaining({id: copy}), after: null})
        const {records, conflicts} = await a.shown()
        expect([records.has(copy), conflicts.has(copy)]).toEqual([false, false])
        expect(conflicts.get(S)?.content?.map(({change}) => change)).toContain(again)
    })

    it('refuses to drop a record or remove an entry that is not there', async () => {
            await b.change(sample(U, 'u.wav'))
        const received = await a.receive(b)
        await expect(a.commit({records: [], conflicts: new Map([[S, null]])}))
            .rejects.toMatchObject({code: 'BAD_RECORD', details: [S]})
        const merge = a.meta('merge')
        for (const [id, removed] of [[U, {dropped: [U]}], [S, {conflicts: new Map([[S, null]])}]] as const) {
            await expect(a.journal.commit(start, merge, {records: [], conflicts: NONE, ...removed}, received))
                .rejects.toMatchObject({code: 'BAD_RECORD', details: [id]})
        }
        expect(await a.journal.head()).toBe(start)
    })
})
