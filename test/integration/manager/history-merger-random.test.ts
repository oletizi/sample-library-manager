/**
 * Random histories on real journals. What is read from git for a merge is compared with the known history, change by
 * change, and each merged journal with what the whole history says, worked out without any merge.
 *
 * Which fields a change wrote comes from the product's writtenFields on both sides of the comparison. So a fault in
 * that does not show here, but only in the fixed tests of settling, and in those that name the fields themselves.
 */
import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {mergeHistory} from "@/manager/merge/history-merger"
import {Side} from "@/manager/merge/merge"
import {settleAsShown, settleChange} from "@/manager/merge/settle"
import {ShownDelta} from "@/manager/merge/types"
import {findClashes} from "@/manager/paths"
import {ChangeId, ChangeKind, SampleRecord} from "@/manager/types"
import {EMPTY, startHistory, State} from "../../unit/manager/merge/merge-fixtures"
import {CONTENTS, randomChange, randomRules, startGraph} from "../../unit/manager/merge/random-change"
import {generator, pick} from "../../unit/manager/merge/random-library"
import {seedsFrom} from "../../unit/manager/merge/seeds"
import {expectSame} from "../../unit/manager/merge/settle-fixtures"
import {createJournalLab, JournalLab, Station} from "./journal-lab"

// Not from 1, as the first 14 reach only one "copy dropped by a merge", which is the rarest of the goals below.
const USUAL = '29:14'
/** JOURNAL_SEEDS=first:count runs others. */
const [FIRST, RUNS] = seedsFrom('JOURNAL_SEEDS', USUAL)
const AT_ONCE = 6

/** What the runs have to reach, and how often. */
const GOALS = {
    'merged': 40, 'forwarded': 20, 'nothing new': 20, 'criss-cross merge': 5, 'side that holds a merge': 20,
    'two writes of one field on one side': 30, 'change dated before the one it was made after': 30,
    'conflict that both sides wrote': 15, 'settled as shown': 3, 'copy dropped by a merge': 2,
    'sample set back to an earlier record': 5, 'whole history received at once': 14,
    'only one of the two files altered': 5, 'several latest writes on one side': 10,
    'rules on both sides': 15, 'rules removed': 5, 'machine put back': 10, 'rules of one machine written apart': 5,
}
type Goal = keyof typeof GOALS
const reached = new Map<string, number>()
const reach = (goal: Goal) => void reached.set(goal, (reached.get(goal) ?? 0) + 1)

/** A machine, what it has by the known history, and where its journal is. */
interface Player {
    readonly station: Station
    /** What it has been, to be put back to. */
    readonly backups: {readonly state: State, readonly head: ChangeId, readonly refs: string}[]
    /** Then others can have had changes from it that it lacks. */
    wasPutBack: boolean
    state: State
    head: ChangeId
}

let lab: JournalLab

beforeAll(async () => {
    lab = await createJournalLab()
})

afterAll(() => lab.cleanUp())

function fail(what: string, ...details: readonly unknown[]): never {
    throw new Error(`${what}: ${details.map(detail => JSON.stringify(detail)).join(', ')}`)
}

async function run(seed: number): Promise<void> {
    const random = generator(seed)
    // Of its own, so that the choice of folders does not depend on how many samples there are.
    const choices = generator(-seed)
    const history = startHistory()
    const graph = startGraph()
    const dates = new Map<ChangeId, number>()

    /** Compares one side read from git with the known history: every change ID, not only which fields are there. */
    function checkSide(side: Side, state: State, other: State): void {
        expectSame(side.shown, state.shown)
        expectSame(side.own, new Set([...state.seen].filter(id => !other.seen.has(id))))
        expectSame(side.holdings, history.sideOf(state, other).holdings)
        const latest = history.latestOf(state, other)
        expectSame([...side.newest.keys()].sort(), [...latest.keys()].sort())
        for (const [id, fields] of latest) {
            const read = side.newest.get(id)
            expectSame([...read?.keys() ?? []].sort(), [...fields.keys()].sort())
            for (const [field, changes] of fields) {
                const change = read?.get(field) ?? ''
                if (!changes.has(change)) {
                    fail('Wrong newest change', id, field, change, [...changes])
                }
                // Where the changes are several, no single one is the newest, and the entry has to name them.
                if (changes.size > 1) {
                    reach('several latest writes on one side')
                }
            }
        }
        if (history.mostWrites(state, other) > 1) reach('two writes of one field on one side')
    }

    /** Clocks that are off by years, now and then the same for two changes. */
    const tick = ({station}: Player, by = random) => void (station.clock.now = new Date(by(5) * 1e11 + by(3) * 1000))

    async function record(player: Player, delta: ShownDelta, kind: ChangeKind = 'edit'): Promise<void> {
        tick(player, kind === 'edit' ? random : choices)
        const {station, state, head} = player
        for (const {id} of delta.records) {
            if (state.shown.conflicts.has(id) && !delta.conflicts.has(id)) reach('only one of the two files altered')
        }
        const isRecordKept = [...delta.conflicts.keys()].some(id => !delta.records.some(record => record.id === id))
        if (isRecordKept) reach('only one of the two files altered')
        player.head = await station.journal.commit(head, station.meta(kind), delta)
        dates.set(player.head, station.clock.now.getTime())
        if ((dates.get(head) ?? 0) > station.clock.now.getTime()) reach('change dated before the one it was made after')
        player.state = history.record(state, delta, player.head)
        graph.add(player.state, state)
        pasts.push(player.state)
    }

    /** Ours receives theirs. If that was put back and lacks what ours has had from it, it has to get that first. */
    async function receive(ours: Player, theirs: Player): Promise<void> {
        tick(ours)
        try {
            expectSame(await ours.station.receive(theirs.station), theirs.head)
        } catch (e) {
            if (!theirs.wasPutBack || !(e instanceof ManagerError) || !e.message.includes('restored from a backup')) {
                throw e
            }
            await merge(theirs, ours)
            expectSame(await ours.station.receive(theirs.station), theirs.head)
        }
    }

    async function merge(ours: Player, theirs: Player): Promise<void> {
        await receive(ours, theirs)
        const [mine, other] = [ours.state, theirs.state]
        const {journal} = ours.station
        checkSide(await journal.side(ours.head, theirs.head), mine, other)
        checkSide(await journal.side(theirs.head, ours.head), other, mine)
        const {head, result} = await mergeHistory(journal, theirs.head, ours.station.meta('merge'))
        expectSame(await journal.head(), head)
        if (graph.has(mine, other)) {
            expectSame([head, result], [ours.head, 'nothing-new'])
            return reach('nothing new')
        }
        if (graph.has(other, mine)) {
            expectSame([head, result], [theirs.head, 'forwarded'])
            ours.state = other
            reach('forwarded')
        } else {
            expectSame(result, 'merged')
            reach('merged')
            if (graph.isCrissCross(mine, other)) reach('criss-cross merge')
            if (merges.some(state => graph.has(mine, state) !== graph.has(other, state))) reach('side that holds a merge')
            // This compares the merge rule itself with the whole history, both ways round.
            const merged = history.merge(mine, other)
            const writers = [history.writersOf(mine, other), history.writersOf(other, mine)]
            if (writers.every(({size}) => size > 0)) reach('rules on both sides')
            if ([...writers[0]].some(machine => writers[1].has(machine))) reach('rules of one machine written apart')
            const latest = [history.latestOf(mine, other), history.latestOf(other, mine)]
            if ([...latest[0]].some(([id, fields]) => [...fields.keys()].some(field => latest[1].get(id)?.has(field)))) {
                reach('conflict that both sides wrote')
            }
            if ([...mine.shown.records.keys()].some(id => !merged.shown.records.has(id))) reach('copy dropped by a merge')
            graph.add(merged, mine, other)
            merges.push(merged)
            dates.set(head, ours.station.clock.now.getTime())
            ours.state = merged
        }
        ours.head = head
        expectSame(await ours.station.shown(), history.plainly(ours.state))
    }

    /** Puts a machine back to what it once had, as from a backup, with what it knew of the others. */
    async function putBack(player: Player): Promise<void> {
        const {station} = player
        const {state, head, refs} = pick(choices, player.backups)
        if (head !== player.head) {
            const kept = refs.split('\n').map(line => line.split(' '))
            const names = new Set(kept.map(([name]) => name))
            const gone = (await station.refs()).split('\n').map(line => line.split(' ')[0]).filter(name => !names.has(name))
            await station.git(['update-ref', '--stdin'],
                [...kept.map(([name, id]) => `update ${name} ${id}\n`), ...gone.map(name => `delete ${name}\n`)].join(''))
            Object.assign(player, {state, head, wasPutBack: true})
            reach('machine put back')
        }
    }

    async function chooseFolders(player: Player): Promise<void> {
        const {machine: {id}} = player.station
        const rules = randomRules(choices, player.state.shown.holdings.get(id))
        await record(player, {records: [], conflicts: new Map(), holdings: new Map([[id, rules]])}, rules === null ? 'hold' : 'release')
        if (rules === null) reach('rules removed')
    }

    /** Edits a sample again that is in conflict elsewhere, if there is one: its copy there has then had its day. */
    async function editUnaware(player: Player, elsewhere: Player): Promise<void> {
        const id = [...elsewhere.state.shown.conflicts.values()].find(({content}) => content !== undefined)?.id
        const own = player.state.shown.records.get(id ?? '')
        if (own !== undefined && !own.deleted && !player.state.shown.conflicts.has(own.id)) {
            await record(player, settleChange(player.state.shown, [{...own, content: pick(random, CONTENTS)}]))
            await merge(elsewhere, player)
        }
    }

    /** What an undo asks for: a sample as it was in any earlier state, or nothing if its place is taken. */
    function randomRevert({state: {shown}}: Player): SampleRecord | null {
        const earlier = [...pick(random, pasts).shown.records.values()].filter(record =>
            shown.records.has(record.id) && !isDeepStrictEqual(shown.records.get(record.id), record))
        const record = earlier.length === 0 ? null : pick(random, earlier)
        const isFree = record !== null && findClashes(new Map(shown.records).set(record.id, record).values()).length === 0
        return isFree ? record : null
    }

    const pasts: State[] = [EMPTY]
    const merges: State[] = []
    const base: Player = {station: await lab.station(`${seed}-base`), state: EMPTY, head: '', backups: [], wasPutBack: false}
    base.head = await base.station.journal.head()
    if (random(4) > 0) {
        await record(base, settleChange(EMPTY.shown, ['a.wav', 'D/b.wav'].map((path, n) => (
            {id: `${n}9999999-0000-4000-8000-000000000000`, path, content: pick(random, CONTENTS), deleted: false}))))
    }
    const players: Player[] = []
    for (let n = 3 + random(2); n > 0; n--) {
        players.push({...base, backups: [], station: await lab.station(`${seed}-${n}`, base.station)})
    }
    for (let step = 18 + random(14); step > 0; step--) {
        const player = pick(random, players)
        player.backups.push({state: player.state, head: player.head, refs: await player.station.refs()})
        if (choices(6) === 0) {
            if (choices(2) === 0) {
                // It chooses, another gets that, and it is put back to before. Then it chooses without knowing of it.
                await chooseFolders(player)
                await merge(players[(players.indexOf(player) + 1) % players.length], player)
                await putBack(player)
            }
            await chooseFolders(player)
        }
        const conflicted = [...player.state.shown.conflicts.keys()]
        if (random(100) < 35) {
            const other = pick(random, players)
            if (other !== player) {
                // Now and then the two merge each other's changes at the same time, so that their histories cross.
                const before = random(3) > 0 ? null
                    : {...player, station: await lab.station(`${seed}-before`, player.station)}
                await merge(player, other)
                if (before !== null) {
                    await merge(other, before)
                }
                await editUnaware(other, player)
            }
        } else if (conflicted.length > 0 && random(4) === 0) {
            await record(player, settleAsShown(player.state.shown, new Set([pick(random, conflicted)])))
            reach('settled as shown')
        } else {
            const revert = random(4) === 0 ? randomRevert(player) : null
            if (revert !== null) {
                await record(player, settleChange(player.state.shown, [revert]))
                reach('sample set back to an earlier record')
                continue
            }
            const change = randomChange(random, player.state, step)
            if (change !== null) {
                await record(player, settleChange(player.state.shown, change.wanted))
            }
        }
    }
    // In the end one gets everything, and the last to give its changes then has the same library.
    const [first, ...others] = players
    for (const other of others) {
        await merge(first, other)
    }
    const last = others[others.length - 1]
    await merge(last, first)
    expectSame(await last.station.shown(), await first.station.shown())
    for (const [machine, {rules, change}] of history.rulesOf(first.state)) {
        const [inFile] = await first.station.journal.writtenRules(machine)
        expectSame(inFile, {rules: rules ?? [], writtenBy: change})
    }
    // A machine that was away from the start gets the whole history at once.
    const away = await lab.station(`${seed}-away`)
    expectSame(await away.pull(first.station), {head: first.head, result: 'forwarded'})
    expectSame(await away.shown(), await first.station.shown())
    reach('whole history received at once')
    expectSame(await first.station.journal.problems(), [])
}

it('reads from git exactly the writes that were made, and merges to what the whole history says', async () => {
    const seeds = Array.from({length: RUNS}, (_, n) => FIRST + n)
    await Promise.all(Array.from({length: AT_ONCE}, async () => {
        for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
            try {
                await run(seed)
            } catch (error) {
                seeds.length = 0
                throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : error}`)
            }
        }
    }))
    if (process.env.JOURNAL_SEEDS !== undefined) {
        console.log(Object.fromEntries(reached))
    }
    // The test is worth something only if it reaches these.
    if (RUNS >= Number(USUAL.split(':')[1])) {
        expect(Object.entries(GOALS).filter(([goal, count]) => (reached.get(goal) ?? 0) < count)
            .map(([goal]) => [goal, reached.get(goal)])).toEqual([])
    }
}, 120_000 + RUNS * 20_000)
