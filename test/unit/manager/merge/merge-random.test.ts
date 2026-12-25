import {isDeepStrictEqual} from "node:util"
import {ancestors, findClashes, isUnder, pathKey, rebase} from "@/manager/paths"
import {ChangeId, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {EMPTY, startHistory, State} from "./merge-fixtures"
import {generator, pick, Random} from "./random-library"
import {seedsFrom} from "./seeds"
import {HIGH, LOW, MIDDLE} from "./show-fixtures"

/** MERGE_SEEDS=first:count runs others. */
const [FIRST, RUNS] = seedsFrom('MERGE_SEEDS', '1:600')

// Some differ only in case, accents or how the accent is spelled; some are files where others need a folder.
const PATHS: readonly LibraryPath[] = ['a.wav', 'A.wav', 'é.wav', 'É.wav', 'D', 'D/a.wav', 'd/A.wav', 'D/b.wav',
    'É/a.wav', 'é/D/b.wav', 'é']
// Two with the same first digits.
const CONTENTS: readonly Content[] = [LOW, MIDDLE, HIGH, {hash: HIGH.hash.replace(/0$/, '1'), size: 13},
    {hash: 'd'.repeat(64), size: 14}]

const KINDS = ['added', 'edited', 'moved', 'folder moved', 'deleted', 'brought back', 'version chosen', 'settled as shown',
    'edited twice', 'edited and deleted', 'moved to two places', 'contested name', 'identical at one path',
    'names that differ only in spelling', 'one content written twice', 'one copy settled twice',
    'machine away for most of the run', 'both sides have changes', 'nothing new to merge', 'criss-cross merge',
    'copy dropped by a merge']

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

/** The states that machines have been in, each with those it came from, as git would keep them. */
function startGraph() {
    const before = new Map<State, ReadonlySet<State>>()
    const of = (state: State) => before.get(state) ?? new Set([state])
    return {
        add: (state: State, ...parents: readonly State[]) =>
            void before.set(state, new Set([state, ...parents.flatMap(parent => [...of(parent)])])),
        /** Whether two states parted at more than one point. */
        isCrissCross(a: State, b: State): boolean {
            const shared = [...of(a)].filter(state => of(b).has(state))
            return shared.filter(x => !shared.some(y => y !== x && of(y).has(x))).length > 1
        },
    }
}

/** What the owner asks for on one machine, or nothing if it cannot be done there. */
function randomChange(random: Random, {shown}: State, number: number): {kind: string, wanted: SampleRecord[]} | null {
    const all = [...shown.records.values()]
    const live = all.filter(({deleted}) => !deleted)
    const copies = live.filter(({id}) => shown.conflicts.get(id)?.copyOf !== undefined)
    // Few additions once there are some samples, so that machines change the same ones; and often a choice of versions.
    const op = live.length === 0 ? 0 : copies.length > 0 && random(6) === 0 ? 99 : live.length < 2 ? random(100) : 28 + random(72)
    const chosen = live.length ? pick(random, live) : null
    let found: {kind: string, wanted: SampleRecord[]}
    if (op < 33 || chosen === null) {
        // Several share their first digits, so that short names clash.
        const id = `${`${random(6)}`.repeat(8)}-0000-4000-8000-${`${number}`.padStart(12, '0')}`
        found = {kind: 'added', wanted: [{id, path: pick(random, PATHS), content: pick(random, CONTENTS), deleted: false}]}
    } else if (op < 57) {
        found = {kind: 'edited', wanted: [{...chosen, content: pick(random, CONTENTS)}]}
    } else if (op < 70) {
        found = {kind: 'moved', wanted: [{...chosen, path: pick(random, PATHS)}]}
    } else if (op < 78) {
        const [from] = ancestors(pathKey(chosen.path))
        const inside = from === undefined ? [] : live.filter(({path}) => isUnder(path, from))
        const to = pick(random, ['F', 'G'])
        found = {kind: 'folder moved', wanted: inside.map(r => ({...r, path: rebase(r.path, from, to)}))}
    } else if (op < 86) {
        found = {kind: 'deleted', wanted: [{...chosen, deleted: true}]}
    } else if (op < 93) {
        const dead = all.filter(({deleted}) => deleted)
        found = {kind: 'brought back', wanted: dead.length ? [{...pick(random, dead), deleted: false}] : []}
    } else {
        // `rm` of the version shown and `mv` of the copy to its place.
        const copy = copies.length ? pick(random, copies) : null
        const source = shown.records.get(shown.conflicts.get(copy?.id ?? '')?.copyOf ?? '')
        found = {kind: 'version chosen', wanted: copy && source
            ? [{...source, deleted: true}, {...copy, path: source.path}] : []}
    }
    const wanted = found.wanted.filter(record => !isDeepStrictEqual(record, shown.records.get(record.id)))
    const after = new Map([...shown.records, ...wanted.map(r => [r.id, r] as const)])
    return wanted.length === 0 || findClashes(after.values()).length > 0 ? null : {kind: found.kind, wanted}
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
    const history = startHistory(`${seed}`)
    const settled: Settled = new Map()
    const graph = startGraph()
    // Mostly the machines begin with the same samples, which they then change apart.
    const start = random(4) === 0 ? EMPTY : history.change(EMPTY, ...['a.wav', 'D/b.wav'].map((path, n) => (
        {id: `${n}9999999-0000-4000-8000-000000000000`, path, content: pick(random, CONTENTS), deleted: false})))
    const machines = Array.from({length: 3 + random(3)}, () => start)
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
        if ([...a.shown.records.keys()].some(id => !merged.shown.records.has(id))) kinds.add('copy dropped by a merge')
        check(history, merged, settled, kinds)
        if (!isMerge) {
            // In git no change is made then: one of the two has everything.
            return theirs === 0 ? a : b
        }
        graph.add(merged, a, b)
        return merged
    }

    for (let step = 0; step < steps; step++) {
        const at = random(machines.length)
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
    const [first, ...others] = results.map(({shown: {records, conflicts}}) => [[...records], [...conflicts]])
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
    if (RUNS >= 600) {
        expect([...found].filter(([, count]) => count < 20)).toEqual([])
    }
    expect(found.size).toBe(KINDS.length)
})
