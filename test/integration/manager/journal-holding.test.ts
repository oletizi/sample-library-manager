/** The folders that each machine holds, as the journal records them, and which folders were moved between two changes. */
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {ManagerError} from "@/manager/errors"
import {FolderMove} from "@/manager/holding/follow"
import {onlyHeld, Rules} from "@/manager/holding/rules"
import {serializeRules} from "@/manager/holding/rules-file"
import {openJournal} from "@/manager/journal/git-journal"
import {settleChange} from "@/manager/merge/settle"
import {isUnder, rebase} from "@/manager/paths"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeId, ChangeKind, ChangeMeta, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, NONE, runner, Station} from "./journal-lab"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'

const DRUMS = onlyHeld(['Drums'])
const BASS = onlyHeld(['Bass'])
const NO_PADS: Rules = [{folder: 'Pads', held: false}]

function sample(id: SampleId, path: LibraryPath, digit = '1'): SampleRecord {
    return {id, path, content: {hash: digit.repeat(64), size: 10}, deleted: false}
}

const rulesFile = ({machine}: Station): string => `holdings/${machine.id}`

let lab: JournalLab
let base: Station
/** The change that all begin with. It adds S and T. */
let start: ChangeId
let a: Station
let b: Station
let c: Station

beforeAll(async () => {
    lab = await createJournalLab()
    base = await lab.station('base')
    start = await base.change(sample(S, 'Drums/kick.wav'), sample(T, 'Bass/sub.wav'))
})

beforeEach(async () => {
    [a, b, c] = await Promise.all(['a', 'b', 'c'].map(name => lab.station(name, base)))
})

afterAll(() => lab.cleanUp())

async function refusal(work: Promise<unknown>): Promise<ManagerError> {
    const error = await work.then(() => null, (e: unknown) => e)
    if (!(error instanceof ManagerError)) {
        throw new Error(`Not refused: ${error}`)
    }
    return error
}

/** Merges two histories on machines of their own, each into the other, and returns both. */
async function mergedBothWays(one: Station, other: Station): Promise<readonly Station[]> {
    const [mine, theirs] = [await lab.station('mine', one), await lab.station('theirs', other)]
    expect([(await mine.pull(other)).result, (await theirs.pull(one)).result]).toEqual(['merged', 'merged'])
    expect(await theirs.shown()).toEqual(await mine.shown())
    return [mine, theirs]
}

it('writes, reads and removes the rules of a machine, and tells which change wrote them last', async () => {
    const {journal, machine: {id}} = a
    expect(await journal.writtenRules(id)).toEqual({rules: [], writtenBy: null})
    const first = await a.hold(DRUMS)
    expect(await journal.writtenRules(id)).toEqual({rules: DRUMS, writtenBy: first})
    expect(`${await a.git(['cat-file', 'blob', `main:holdings/${id}`])}\n`).toBe(serializeRules(DRUMS))
    const second = await a.hold(BASS)
    const later = await a.change(sample(U, 'u.wav'))
    expect(await journal.writtenRules(id)).toEqual({rules: BASS, writtenBy: second})
    expect(await journal.writtenRules(id, first)).toEqual({rules: DRUMS, writtenBy: first})
    expect(await journal.writtenRules(id, start)).toEqual({rules: [], writtenBy: null})
    expect(await journal.writtenRules(b.machine.id)).toEqual({rules: [], writtenBy: null})

    const third = await a.hold(null)
    expect(await journal.writtenRules(id)).toEqual({rules: [], writtenBy: third})
    expect(await a.git(['ls-tree', '-r', '--name-only', 'main', 'holdings'])).toBe('')
    expect(await journal.writtenRules(id, later)).toEqual({rules: BASS, writtenBy: second})
    expect(await journal.problems()).toEqual([])
    // Also in a history that was only received.
    expect(await b.journal.writtenRules(id, await b.receive(a))).toEqual({rules: [], writtenBy: third})
    expect(await b.journal.writtenRules(id, second)).toEqual({rules: BASS, writtenBy: second})

    expect((await refusal(journal.writtenRules(id, 'f'.repeat(40)))).code).toBe('NOT_FOUND')
    expect((await refusal(journal.writtenRules('My Mac'))).code).toBe('BAD_RECORD')
})

it('does not read the whole history as long as no machine has written rules', async () => {
    const asked: string[] = []
    const watched = await openJournal({run: (command, args, options) => {
        asked.push(args.join(' '))
        return runner.run(command, args, options)
    }}, a.dir, a.machine, () => new Date())
    await a.change(sample(U, 'u.wav'))
    expect(await watched.writtenRules(a.machine.id)).toEqual({rules: [], writtenBy: null})
    expect(asked.filter(line => line.includes('rev-list --parents'))).toEqual([])
    const first = await a.hold(DRUMS)
    expect(await watched.writtenRules(a.machine.id)).toEqual({rules: DRUMS, writtenBy: first})
    expect(asked.filter(line => line.includes('rev-list --parents'))).toHaveLength(1)
})

it('goes by the history and not by the clocks to tell which change wrote the rules last', async () => {
    a.clock.now = new Date(2_000_000_000_000)
    await a.hold(DRUMS)
    a.clock.now = new Date(1000)
    const last = await a.hold(BASS)
    await b.change(sample(U, 'u.wav'))
    for (const station of await mergedBothWays(a, b)) {
        expect(await station.journal.writtenRules(a.machine.id)).toEqual({rules: BASS, writtenBy: last})
    }
})

it('does not write rules that cannot be read back, nor remove what is not there', async () => {
    const {journal, machine: {id}} = a
    const write = (machine: string, rules: Rules | null) =>
        journal.commit(start, a.meta('hold'), {records: [], conflicts: NONE, holdings: new Map([[machine, rules]])})
    for (const [machine, rules] of [[id, null], [id, []], [id, [{folder: 'Drums', held: true}]], ['My Mac', DRUMS], ['My Mac', null]] as const) {
        expect(await refusal(write(machine, rules))).toMatchObject({code: 'BAD_RECORD', details: [machine]})
    }
    expect(await journal.head()).toBe(start)
})

it('finds rules in our own journal that cannot be read, also where a later change has put them right', async () => {
    const message = JSON.stringify(a.meta('hold'))
    await a.commitRaw({[rulesFile(a)]: 'odd\n'}, {message})
    await a.commitRaw({[rulesFile(a)]: serializeRules(DRUMS)}, {message})
    expect(await a.journal.problems()).toEqual([expect.stringContaining(`Bad rules of the machine "${a.machine.id}"`)])
})

describe('merging', () => {
    it('a merge takes the rules from the side that wrote them, whichever machine merges', async () => {
        const change = await b.change(sample(U, 'u.wav'))
        const first = await a.hold(DRUMS)
        const none = new Map()
        expect((await a.journal.side(first, start)).holdings).toEqual(new Map([[a.machine.id, [{change: first, rules: DRUMS}]]]))
        expect((await b.journal.side(change, start)).holdings).toEqual(none)
        const [mine, theirs] = await mergedBothWays(a, b)
        expect((await mine.shown()).holdings).toEqual(new Map([[a.machine.id, DRUMS]]))
        expect((await mine.shown()).records.size).toBe(3)

        // Others are written again while one side still has the older ones.
        await a.hold(BASS)
        await theirs.change(sample(T, 'low.wav'))
        const [again] = await mergedBothWays(a, theirs)
        expect((await again.shown()).holdings).toEqual(new Map([[a.machine.id, BASS]]))
        expect((await theirs.pull(again)).result).toBe('forwarded')
        expect((await theirs.shown()).holdings).toEqual(new Map([[a.machine.id, BASS]]))

        // So too where they are removed.
        const last = await a.hold(null)
        await again.change(sample(T, 'lower.wav'))
        expect((await a.journal.side(last, start)).holdings).toEqual(new Map([[a.machine.id, [{change: last, rules: null}]]]))
        for (const station of await mergedBothWays(a, again)) {
            expect((await station.shown()).holdings).toEqual(none)
            expect(await station.journal.writtenRules(a.machine.id)).toEqual({rules: [], writtenBy: last})
        }
    })

    it('rules written and then set back to what they were are written all the same', async () => {
        const first = await a.hold(DRUMS)
        await b.pull(a)
        await b.change(sample(U, 'u.wav'))
        await a.hold(BASS)
        const last = await a.hold(DRUMS)
        expect((await a.journal.side(last, first)).holdings).toEqual(new Map([[a.machine.id, [{change: last, rules: DRUMS}]]]))
        for (const station of await mergedBothWays(a, b)) {
            expect(await station.journal.writtenRules(a.machine.id)).toEqual({rules: DRUMS, writtenBy: last})
        }
    })

    it('rules written again as they are count as written, though no file is altered', async () => {
        const first = await a.hold(DRUMS)
        await b.pull(a)
        await b.change(sample(U, 'u.wav'))
        const again = await a.hold(DRUMS)
        expect(await a.git(['diff-tree', '-r', first, again])).toBe('')
        expect(await a.journal.writtenRules(a.machine.id)).toEqual({rules: DRUMS, writtenBy: again})
        expect((await a.journal.side(again, first)).holdings).toEqual(new Map([[a.machine.id, [{change: again, rules: DRUMS}]]]))
        for (const station of await mergedBothWays(a, b)) {
            expect(await station.journal.writtenRules(a.machine.id)).toEqual({rules: DRUMS, writtenBy: again})
        }
    })

    it('three machines with rules of their own merge in every order and have the same rules', async () => {
        await a.hold(DRUMS)
        await b.hold(BASS)
        await c.hold(NO_PADS)
        await b.change(sample(S, 'b.wav'))
        await c.change(sample(S, 'c.wav'))
        const expected = new Map([[a.machine.id, DRUMS], [b.machine.id, BASS], [c.machine.id, NO_PADS]])
        const orders = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]
        const libraries = (await Promise.all(orders.map(async ([x, y, z]) => {
            // One after the other, and the last two first.
            const one = await lab.station('one', x)
            await one.pull(y)
            await one.pull(z)
            const pair = await lab.station('pair', y)
            await pair.pull(z)
            const other = await lab.station('other', x)
            await other.pull(pair)
            return [await one.shown(), await other.shown()]
        }))).flat()
        expect(libraries).toHaveLength(12)
        for (const library of libraries) {
            expect(library.holdings).toEqual(expected)
            expect(library).toEqual(libraries[0])
        }
    }, 120_000)
})

describe('moves', () => {
    const record = async (station: Station, meta: ChangeMeta, wanted: readonly SampleRecord[]): Promise<ChangeId> =>
        station.journal.commit(await station.journal.head(), meta, settleChange(await station.shown(), wanted))

    async function rebased(station: Station, {from, to}: FolderMove): Promise<readonly SampleRecord[]> {
        const wanted = [...(await station.shown()).records.values()].filter(({path}) => isUnder(path, from))
            .map(sampled => ({...sampled, path: rebase(sampled.path, from, to)}))
        expect(wanted).not.toEqual([])
        return wanted
    }

    async function move(station: Station, from: LibraryPath, to: LibraryPath): Promise<ChangeId> {
        const moved = {from, to}
        return record(station, {...station.meta('move'), moved}, await rebased(station, moved))
    }

    /** Takes a change back, or an undo, which moves this. */
    async function reverse(station: Station, kind: 'undo' | 'redo', target: ChangeId, moved: FolderMove, path?: LibraryPath): Promise<ChangeId> {
        const meta = {...station.meta(kind), target}
        return record(station, path === undefined ? meta : {...meta, path}, await rebased(station, moved))
    }

    const KIT = {from: 'Drums', to: 'Kit'}
    const LOW = {from: 'Bass', to: 'Low'}
    const back = ({from, to}: FolderMove): FolderMove => ({from: to, to: from})

    it('moves since a change: with merges, an undo, an undo of the undo and a redo; not one with a path', async () => {
        const mine = await move(a, KIT.from, KIT.to)
        const hold = await b.hold(DRUMS)
        const theirs = await move(b, LOW.from, LOW.to)
        const {head: merge} = await a.pull(b)
        const undo = await reverse(a, 'undo', mine, back(KIT))
        const again = await reverse(a, 'undo', undo, KIT)
        const third = await reverse(a, 'undo', again, back(KIT))
        const redo = await reverse(a, 'redo', third, KIT)
        const part = await reverse(a, 'undo', theirs, back(LOW), 'Low/sub.wav')
        const partAgain = await reverse(a, 'redo', part, LOW)
        await a.change(sample(U, 'u.wav'))
        const end = await reverse(a, 'undo', theirs, back(LOW))

        const {journal} = a
        // The second can come first only once the hold before it has.
        const apart = mine < hold || mine < theirs ? [KIT, LOW] : [LOW, KIT]
        expect(await journal.movesSince(start, end)).toEqual([...apart, back(KIT), KIT, back(KIT), KIT, back(LOW)])
        // What the change acts on can be older than what is known.
        expect(await journal.movesSince(merge, end)).toEqual([back(KIT), KIT, back(KIT), KIT, back(LOW)])
        expect(await journal.movesSince(third, redo)).toEqual([KIT])
        expect(await journal.movesSince(redo, partAgain)).toEqual([])
        expect(await journal.movesSince(partAgain, end)).toEqual([back(LOW)])
        // One side only, and nothing.
        expect(await journal.movesSince(mine, merge)).toEqual([LOW])
        expect(await journal.movesSince(theirs, merge)).toEqual([KIT])
        expect(await journal.movesSince(end, merge)).toEqual([])
        expect((await refusal(journal.movesSince('f'.repeat(40), end))).code).toBe('NOT_FOUND')
        expect((await refusal(journal.movesSince(start, 'f'.repeat(40)))).code).toBe('NOT_FOUND')
    })

    it('lets in no undo of a change that its history does not have, as nobody could tell what it moved', async () => {
        const target = 'f'.repeat(40)
        const meta = {...a.meta('undo'), target}
        const reason = expect.stringContaining('which its history does not have')
        expect(await refusal(a.journal.commit(start, meta, {records: [], conflicts: NONE}))).toMatchObject({code: 'BAD_RECORD', message: reason})
        const stray = await a.commitRaw({}, {message: JSON.stringify(meta)})
        expect(await refusal(b.receive(a))).toMatchObject({code: 'JOURNAL_REFUSED', details: [stray, target]})
        expect(await refusal(a.journal.movesSince(start, stray))).toMatchObject({code: 'BAD_RECORD', details: [stray, target]})
    })

    it('lets in no undo of a change made apart, be it alone or with a merge that brings both', async () => {
        const target = await move(a, KIT.from, KIT.to)
        const received = await b.receive(a)
        const meta = {...b.meta('undo'), target}
        const stray = await b.commitRaw({}, {message: JSON.stringify(meta)})
        const refused = {code: 'JOURNAL_REFUSED', details: [stray, target], message: expect.stringContaining('which its history does not have')}
        expect(await refusal(c.receive(b))).toMatchObject(refused)
        await b.commitRaw({[journalFile(S)]: serializeRecord(sample(S, 'Kit/kick.wav'))}, {mergedWith: received})
        expect(await refusal(c.receive(b))).toMatchObject(refused)
        // One made after the merge is as it should be.
        await a.pull(c)
        await c.change(sample(U, 'u.wav'))
        await a.pull(c)
        await reverse(a, 'undo', target, back(KIT))
        expect(await b.receive(a)).toBe(await a.journal.head())
    })

    it('moves are complete and in order where a clock was wrong', async () => {
        a.clock.now = new Date(2_000_000_000_000)
        const mine = await move(a, KIT.from, KIT.to)
        // Git by itself gives up looking for what both have after a few changes with an older date than the rest.
        b.clock.now = new Date(0)
        const steps = Array.from({length: 9}, (_, n) => ({from: n === 0 ? 'Bass' : `Bass ${n}`, to: `Bass ${n + 1}`}))
        for (const {from, to} of steps) {
            await move(b, from, to)
        }
        const received = await a.receive(b)
        expect(await a.journal.movesSince(mine, received)).toEqual(steps)
        expect(await a.journal.movesSince(received, mine)).toEqual([KIT])
        const {head} = await a.pull(b)
        const last = await move(a, 'Kit', 'Kits')
        expect(await a.journal.movesSince(received, last)).toEqual([KIT, {from: 'Kit', to: 'Kits'}])
        expect(await a.journal.movesSince(mine, head)).toEqual(steps)
    })

    it('two moves keep their order when a third history arrives', async () => {
        await move(a, 'Drums', 'Kit')
        await move(b, 'Drums', 'Percussion')
        await move(c, 'Drums', 'Beats')
        await move(c, 'Beats', 'Hits')
        const ofC = (moved: FolderMove): boolean => ['Beats', 'Hits'].includes(moved.to)
        const orders = []
        for (const [x, y] of [[a, b], [b, a]]) {
            const station = await lab.station('merging', x)
            const {head: two} = await station.pull(y)
            const before = await station.journal.movesSince(start, two)
            expect(before).toHaveLength(2)
            const {head: three} = await station.pull(c)
            const after = await station.journal.movesSince(start, three)
            expect(after.filter(ofC)).toEqual([{from: 'Drums', to: 'Beats'}, {from: 'Beats', to: 'Hits'}])
            expect(after.filter(moved => !ofC(moved))).toEqual(before)
            orders.push(after)
        }
        expect(orders[1]).toEqual(orders[0])
    })
})

describe('what other machines refuse', () => {
    const message = (station: Station, kind: ChangeKind, more: object = {}): string =>
        `x\n\n${JSON.stringify({...station.meta(kind), ...more})}\n`
    const drums = serializeRules(DRUMS)
    const bass = serializeRules(BASS)
    const moved = {from: 'Drums', to: 'Kit'}
    const atKit = {[journalFile(S)]: serializeRecord(sample(S, 'Kit/kick.wav'))}

    /** b merges a, whose rules it has as they were before a wrote others; `isOurs` tells whose history comes first. */
    async function mergedWithRules(isOurs: boolean, text: string | null): Promise<unknown> {
        await a.hold(DRUMS)
        await b.pull(a)
        await b.change(sample(U, 'u.wav'))
        await a.hold(BASS)
        if (isOurs) {
            return b.commitRaw({[rulesFile(a)]: text}, {mergedWith: await b.receive(a)})
        }
        const other = await a.receive(b)
        await b.git(['fetch', '--quiet', a.dir, 'main:refs/other/a'])
        await b.git(['update-ref', 'refs/heads/main', 'refs/other/a'])
        return b.commitRaw({[rulesFile(a)]: text, [journalFile(U)]: serializeRecord(sample(U, 'u.wav'))}, {mergedWith: other})
    }

    const HOLD = 'may alter only the folders of its own machine'

    it.each<[string, string, () => Promise<unknown>]>([
        ['a hold that also alters a record', HOLD, () => b.commitRaw({[rulesFile(b)]: drums, ...atKit}, {message: message(b, 'hold')})],
        ['a release that also alters an entry', HOLD, () => b.commitRaw(
            {[rulesFile(b)]: drums, [conflictFile(T)]: serializeConflict({id: T, copyOf: S})}, {message: message(b, 'release')})],
        ['a hold that alters the rules of another machine', HOLD, () => b.commitRaw({[rulesFile(a)]: drums}, {message: message(b, 'hold')})],
        ['a hold that alters its own rules and those of another', HOLD,
            () => b.commitRaw({[rulesFile(a)]: drums, [rulesFile(b)]: drums}, {message: message(b, 'hold')})],
        ['an add that alters rules', 'only a hold or a release', () => b.commitRaw({[rulesFile(b)]: drums}, {message: message(b, 'add')})],
        ['an edit that removes rules', 'only a hold or a release', async () => {
            await b.hold(DRUMS)
            await b.commitRaw({[rulesFile(b)]: null})
        }],
        ['rules that are not in their one form', 'exact form',
            () => b.commitRaw({[rulesFile(b)]: 'hold "Drums"\n'}, {message: message(b, 'hold')})],
        ['an empty file of rules', 'no file', () => b.commitRaw({[rulesFile(b)]: ''}, {message: message(b, 'hold')})],
        ['rules that can be executed', 'mode 100755',
            () => b.commitRaw({[rulesFile(b)]: drums}, {message: message(b, 'hold'), mode: '100755'})],
        ['a merge with rules that neither parent has', 'last written', () => mergedWithRules(true, serializeRules(NO_PADS))],
        ['the same with the other parent first', 'last written', () => mergedWithRules(false, serializeRules(NO_PADS))],
        ['a merge with the older rules of the two', 'last written', () => mergedWithRules(true, drums)],
        ['the same with the newer first', 'last written', () => mergedWithRules(false, drums)],
        ['a merge without the rules', 'last written', () => mergedWithRules(true, null)],
        ['a merge with rules of a machine that has none', 'last written', async () => {
            const other = await b.receive(await changed(a))
            await b.change(sample(T, 't.wav'))
            await b.commitRaw({[rulesFile(c)]: drums, [journalFile(U)]: serializeRecord(sample(U, 'u.wav'))}, {mergedWith: other})
        }],
        ['a move without `moved`', 'Bad metadata', () => b.commitRaw(atKit, {message: message(b, 'move')})],
        ['a move from the whole library', 'Bad metadata',
            () => b.commitRaw(atKit, {message: message(b, 'move', {moved: {...moved, from: ''}})})],
        ['a move to a place outside the library', 'Bad metadata',
            () => b.commitRaw(atKit, {message: message(b, 'move', {moved: {...moved, to: '../Kit'}})})],
        ['a delete with `moved`', 'Bad metadata', () => b.commitRaw(
            {[journalFile(S)]: serializeRecord({...sample(S, 'Drums/kick.wav'), deleted: true})}, {message: message(b, 'delete', {moved})})],
        ['a file holdings/x/y', HOLD, () => b.commitRaw({'holdings/x/y': drums}, {message: message(b, 'hold')})],
        ['a file holdings/x/y in a merge', 'where the format has none', async () => {
            await b.change(sample(T, 't.wav'))
            await b.commitRaw({'holdings/x/y': drums, [journalFile(U)]: serializeRecord(sample(U, 'u.wav'))},
                {mergedWith: await b.receive(await changed(a))})
        }],
    ])('refuses %s, and keeps the ref where it was', async (_, reason, make) => {
        await c.receive(b)
        const before = await c.refs()
        await make()
        expect(await refusal(c.receive(b))).toMatchObject({code: 'JOURNAL_REFUSED', message: expect.stringContaining(reason)})
        expect(await c.refs()).toBe(before)
    })

    /** With a sample of its own, so that a merge has something to bring. */
    async function changed(station: Station): Promise<Station> {
        await station.change(sample(U, 'u.wav'))
        return station
    }

    it('lets in a merge with the newer rules, whichever parent comes first', async () => {
        for (const isOurs of [true, false]) {
            [a, b] = [await lab.station('a', base), await lab.station('b', base)]
            await mergedWithRules(isOurs, bass)
            const receiver = await lab.station('receiver', base)
            expect((await receiver.pull(b)).result).toBe('forwarded')
            expect((await receiver.shown()).holdings).toEqual(new Map([[a.machine.id, BASS]]))
        }
    })

    it.each<[string, ChangeKind, () => Partial<Parameters<Station['commit']>[0]>]>([
        ['a hold with a record', 'hold', () => ({records: [sample(U, 'u.wav')], holdings: new Map([[a.machine.id, DRUMS]])})],
        ['a hold for another machine', 'hold', () => ({holdings: new Map([[b.machine.id, DRUMS]])})],
        ['an edit with rules', 'edit', () => ({holdings: new Map([[a.machine.id, DRUMS]])})],
        ['a move that does not say what it moved', 'move', () => ({records: [sample(S, 'Kit/kick.wav')]})],
    ])('does not record %s itself', async (_, kind, delta) => {
        const before = await a.refs()
        const error = await refusal(a.journal.commit(start, a.meta(kind), {records: [], conflicts: NONE, ...delta()}))
        expect(error.code).toBe('BAD_RECORD')
        expect(await a.refs()).toBe(before)
    })

    it('a journal in format 2 is refused as one of an earlier version', async () => {
        await b.commitRaw({format: '2\n'})
        const reason = expect.stringMatching(/made by an earlier version of this program, in format 2/)
        expect(await refusal(c.receive(b))).toMatchObject({code: 'JOURNAL_REFUSED', message: reason})
        expect(await refusal(openJournal(runner, b.dir, b.machine, () => new Date()))).toMatchObject({code: 'BAD_RECORD', message: reason})
    })
})
