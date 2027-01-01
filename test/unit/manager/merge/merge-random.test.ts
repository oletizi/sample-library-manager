import {isDeepStrictEqual} from "node:util"
import {findClashes, pathKey} from "@/manager/paths"
import {ChangeId, LibraryPath, SampleId} from "@/manager/types"
import {EMPTY, startHistory, State} from "./merge-fixtures"
import {CONTENTS, randomChange, randomRules, startGraph} from "./random-change"
import {generator, pick} from "./random-library"
import {seedsFrom} from "./seeds"

/** MERGE_SEEDS=first:count runs others. */
const [FIRST, RUNS] = seedsFrom('MERGE_SEEDS', '1:700')

const KINDS = ['added', 'edited', 'moved', 'folder moved', 'deleted', 'brought back', 'version chosen', 'settled as shown',
    'edited twice', 'edited and deleted', 'moved to two places', 'contested name', 'identical at one path',
    'names that differ only in spelling', 'one content written twice', 'one copy settled twice',
    'machine away for most of the run', 'both sides have changes', 'nothing new to merge', 'criss-cross merge',
    'copy dropped by a merge', 'rules on both sides', 'rules removed',
    'machine put back', 'rules of one machine written apart', 'rules that neither side showed']

type History = ReturnType<typeof startHistory>

/** Which changes made a sample of its own out of a conflict copy, by the ID of the copy. */
type Settled = Map<SampleId, Set<ChangeId>>

function noteSettled(settled: Settled, before: State, after: State): void {
    const [change] = [...after.seen].filter(id => !before.seen.has(id))
    for (const [id, {copyOf}] of before.shown.conflicts) {
        if (copyOf !== undefined && after.shown.conflicts.get(id)?.copyOf === undefined) {
            settled.set(id, new Set([...settled.get(id) ?? [], change]))
        }
    }
}

/** No two samples in one place, and no audio of a live sample out of sight. */
function check(history: History, state: State, settled: Settled, kinds: Set<string>): void {
    const {records, conflicts} = state.shown
    const live = [...records.values()].filter(({deleted}) => !deleted)
    const clashes = findClashes(live)
    if (clashes.length > 0) {
        throw new Error(`Two samples in one place: ${JSON.stringify(clashes)}`)
    }
    const heard = new Set(live.map(({content}) => content.hash))
    const wants = new Map<string, LibraryPath>()
    for (const [id, {path, content, state: states}] of history.writesOf(state)) {
        if (states.every(({value}) => value === 'deleted')) {
            continue
        }
        const hidden = content.find(({value}) => !heard.has(value.hash))
        if (hidden !== undefined) {
            throw new Error(`The audio ${hidden.value.hash} of ${id} is out of sight`)
        }
        const contents = new Set(content.map(({value}) => value.hash))
        if (contents.size > 1) kinds.add('edited twice')
        if (content.length > contents.size) kinds.add('one content written twice')
        const settlements = settled.get(id)
        if (content.filter(({change}) => settlements?.has(change ?? '')).length > 1) kinds.add('one copy settled twice')
        if (states.some(({value}) => value === 'deleted')) kinds.add('edited and deleted')
        if (new Set(path.map(({value}) => value)).size > 1) kinds.add('moved to two places')
        if (conflicts.get(id)?.sameAs !== undefined) kinds.add('identical at one path')
        if (path.length === 1 && records.get(id)?.path !== path[0].value) kinds.add('contested name')
        const want = path.map(({value}) => value).sort()[0]
        if ((wants.get(pathKey(want)) ?? want) !== want) kinds.add('names that differ only in spelling')
        wants.set(pathKey(want), want)
    }
}

function run(seed: number, kinds: Set<string>): void {
    const random = generator(seed)
    // Of its own, so that the choice of folders does not depend on how many samples there are.
    const choices = generator(-seed)
    const history = startHistory(`${seed}`)
    const settled: Settled = new Map()
    const graph = startGraph()
    // Mostly the machines begin with the same samples, which they then change apart.
    const start = random(4) === 0 ? EMPTY : history.change(EMPTY, ...['a.wav', 'D/b.wav'].map((path, n) => (
        {id: `${n}9999999-0000-4000-8000-000000000000`, path, content: pick(random, CONTENTS), deleted: false})))
    const machines = Array.from({length: 3 + random(3)}, () => start)
    // What each machine has been, for one that is put back from a backup.
    const backups: State[][] = machines.map(state => [state])
    const steps = 10 + random(40)
    // In some runs, some machines neither merge nor are merged until the last steps.
    const away = random(3) === 0 ? 1 + random(machines.length - 1) : 0
    if (away > 0) kinds.add('machine away for most of the run')

    function merge(a: State, b: State): State {
        const [ours, theirs] = [history.sideOf(a, b).own.size, history.sideOf(b, a).own.size]
        const isMerge = ours > 0 && theirs > 0
        kinds.add(isMerge ? 'both sides have changes' : 'nothing new to merge')
        if (isMerge && graph.isCrissCross(a, b)) kinds.add('criss-cross merge')
        const merged = history.merge(a, b)
        const [mine, others] = [history.writersOf(a, b), history.writersOf(b, a)]
        if (mine.size > 0 && others.size > 0) kinds.add('rules on both sides')
        if ([...mine].some(name => others.has(name))) kinds.add('rules of one machine written apart')
        if (history.isNew(merged, a, b)) kinds.add('rules that neither side showed')
        if ([...a.shown.records.keys()].some(id => !merged.shown.records.has(id))) kinds.add('copy dropped by a merge')
        check(history, merged, settled, kinds)
        if (!isMerge) {
            // In git no change is made then: one of the two has everything.
            return theirs === 0 ? a : b
        }
        graph.add(merged, a, b)
        return merged
    }

    function hold(at: number, state: State): State {
        const name = `machine-${at}`
        const rules = randomRules(choices, state.shown.holdings.get(name))
        if (rules === null) kinds.add('rules removed')
        const held = history.hold(state, name, rules)
        graph.add(held, state)
        return held
    }

    /** Now and then a machine is put back before it chooses, or chooses, is put back, and chooses again from either. */
    function chooseFolders(at: number): void {
        const op = choices(6)
        const before = op < 2 ? pick(choices, backups[at]) : machines[at]
        if (before !== machines[at]) kinds.add('machine put back')
        machines[at] = hold(at, before)
        if (op === 2 && away === 0) {
            const both = [machines[at], hold(at, before)]
            const other = (at + 1) % machines.length
            machines[other] = both.reduce(merge, machines[other])
            machines[at] = hold(at, pick(choices, both))
        }
    }

    for (let step = 0; step < steps; step++) {
        const at = random(machines.length)
        backups[at].push(machines[at])
        if (choices(8) === 0) {
            chooseFolders(at)
        }
        const machine = machines[at]
        if (random(100) < 40) {
            const other = random(machines.length)
            const isAway = step < steps * 0.8 && Math.min(at, other) < away
            if (other !== at && !isAway) {
                machines[at] = merge(machine, machines[other])
            }
            continue
        }
        const conflicted = [...machine.shown.conflicts.keys()]
        if (conflicted.length > 0 && random(12) === 0) {
            machines[at] = history.settle(machine, pick(random, conflicted))
            kinds.add('settled as shown')
        } else {
            const change = randomChange(random, machine, step)
            if (change === null) {
                continue
            }
            machines[at] = history.change(machine, ...change.wanted)
            kinds.add(change.kind)
        }
        graph.add(machines[at], machine)
        noteSettled(settled, machine, machines[at])
        check(history, machines[at], settled, kinds)
    }

    const results: State[] = []
    for (let order = 0; order < 6; order++) {
        const pool = [...machines]
        const take = () => pool.splice(random(pool.length), 1)[0]
        while (pool.length > 1) {
            const [a, b] = [take(), take()]
            const merged = merge(a, b)
            pool.push(merged)
            // Now and then one is merged that was merged before.
            if (random(10) < 3) pool.push(pick(random, [a, b, merged]))
        }
        results.push(pool[0])
    }
    const [first, ...others] = results.map(({shown: {records, conflicts, holdings}}) => [[...records], [...conflicts], holdings])
    if (others.some(other => !isDeepStrictEqual(other, first))) {
        throw new Error('Merge orders disagree')
    }
}

it('shows the same library for the same changes, whatever the order of merging, and what the whole history says', () => {
    const found = new Map(KINDS.map(kind => [kind, 0]))
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
        const kinds = new Set<string>()
        try {
            run(seed, kinds)
        } catch (error) {
            throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : error}`)
        }
        kinds.forEach(kind => found.set(kind, (found.get(kind) ?? 0) + 1))
    }
    // The test is worth something only if it reaches every kind of change and conflict.
    if (RUNS >= 700) {
        expect([...found].filter(([, count]) => count < 20)).toEqual([])
    }
    expect(found.size).toBe(KINDS.length)
})
