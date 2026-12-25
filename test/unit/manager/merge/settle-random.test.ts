import {settleAsShown, settleChange} from "@/manager/merge/settle"
import * as showing from "@/manager/merge/show"
import {SampleState, Shown} from "@/manager/merge/types"
import {ancestors, findClashes, isUnder, pathKey, rebase} from "@/manager/paths"
import {SampleId, SampleRecord} from "@/manager/types"
import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {allWritten, applied, expectOnlyAsked, expectSame, settleOneByOne} from "./settle-fixtures"
import {
    generator, Library, pick, Random, randomContent, randomLibrary, randomWrites, shuffled
} from "./random-library"

/** SETTLE_SEEDS=first:count runs others. */
const [FIRST, RUNS] = (process.env.SETTLE_SEEDS ?? '1:2000').split(':').map(Number)

/** Libraries in which many samples want few names, some with the same content, and few IDs begin alike. */
function crowdedLibrary(random: Random): Library {
    const ids = Array.from({length: 4 + random(10)}, () => {
        const digits = Array.from({length: 8}, () => random(16).toString(16)).join('')
        return `${digits}-0000-4000-8000-000000000001`
    })
    if (random(8) === 0) {
        ids.push(ids[0].replace(/1$/, '2'))
    }
    const paths = ['k.wav', 'K.wav', 'D/a.wav', 'D'].slice(0, 1 + random(4))
    // A name that is free only once another is.
    paths.push(conflictName(pick(random, paths), pick(random, ids).slice(0, 8)))
    const isMixed = random(3) === 0
    const several = random(4)
    const contents = 1 + random(4)
    const library: Library = new Map(ids.map(id => [id, {
        path: randomWrites(random, () => paths[random(5) ? 0 : random(paths.length)], isMixed ? 3 : 12),
        content: randomWrites(random, () => randomContent(random, contents), several ? 1000 : 4),
        state: randomWrites(random, (): SampleState => random(12) ? 'live' : 'deleted', isMixed ? 2 : 12),
    }]))
    if (random(6) === 0) {
        const id = copyId(pick(random, ids), randomContent(random, contents).hash)
        library.set(id, {
            path: randomWrites(random, () => paths[0], 12), content: randomWrites(random, () => randomContent(random, contents), 12),
            state: randomWrites(random, (): SampleState => 'live', 12),
        })
    }
    return library
}

const FREE = ['new.wav', 'N/a.wav', 'N/b.wav', 'N', 'D/new.wav', 'k.wav', 'D', 'D/a.wav']

/** Something the owner could ask for: several samples added, moved, edited, deleted or brought back at once. */
function randomChange(random: Random, before: Shown, kinds: Set<string>): SampleRecord[] {
    const wanted = new Map<SampleId, SampleRecord>()
    const all = [...before.records.values()]

    function attempt(kind: string, records: readonly SampleRecord[]): void {
        const next = new Map([...wanted, ...records.map(r => [r.id, r] as const)])
        if (records.length > 0 && findClashes(new Map([...before.records, ...next]).values()).length === 0) {
            records.forEach(r => wanted.set(r.id, r))
            kinds.add(kind)
        }
    }

    // Often the holders of names, whose going matters most.
    const holders = all.filter(r => !r.deleted && !r.path.includes('conflict'))
    for (let n = 1 + random(4); n > 0; n--) {
        const chosen = random(2) && holders.length ? pick(random, holders) : pick(random, all)
        const record = wanted.get(chosen.id) ?? chosen
        const kind = random(7)
        if (kind === 0) {
            const id = `${random(16).toString(16)}eeeeee${n}-0000-4000-8000-00000000000${random(9)}`
            const added = {id, content: randomContent(random, 4), deleted: false}
            if (random(2) || record.deleted) {
                attempt('added', [{...added, path: pick(random, FREE)}])
            } else {
                attempt('replaced by another', [{...record, deleted: true}, {...added, path: record.path}])
            }
        } else if (kind === 1) {
            attempt(record.deleted ? 'brought back elsewhere' : 'moved',
                [{...record, path: random(3) ? pick(random, FREE) : pick(random, all).path, deleted: false}])
        } else if (kind === 2) {
            attempt('edited', record.deleted ? [] : [{...record, content: randomContent(random, 4)}])
        } else if (kind === 3) {
            attempt('deleted', record.deleted ? [] : [{...record, deleted: true}])
        } else if (kind === 4) {
            const dead = all.filter(r => r.deleted && !wanted.has(r.id))
            attempt('brought back', dead.length ? [{...pick(random, dead), deleted: false}] : [])
        } else if (kind === 5) {
            const folders = ancestors(pathKey(record.path))
            const from = folders.length ? folders[0] : ''
            const inside = all.filter(r => !r.deleted && !wanted.has(r.id) && isUnder(r.path, from))
            attempt('folder moved', inside.map(r => ({...r, path: rebase(r.path, from, 'Moved')})))
        } else {
            const source = before.conflicts.get(record.id)?.copyOf ?? record.id
            const family = all.filter(r => !r.deleted && !wanted.has(r.id)
                && (r.id === source || before.conflicts.get(r.id)?.copyOf === source))
            attempt(family.length > 1 ? 'a sample and its copies deleted' : 'deleted',
                family.map(r => ({...r, deleted: true})))
        }
    }
    return [...wanted.values()]
}

const KINDS = ['added', 'replaced by another', 'moved', 'edited', 'deleted', 'brought back', 'brought back elsewhere', 'folder moved',
    'a sample and its copies deleted', 'only an entry changed', 'more than two rounds', 'several settled in one round']

it('reads back what was written: writtenFields equals the fields the change meant to write', () => {
    const found = new Map(KINDS.map(kind => [kind, 0]))
    const rounds = jest.spyOn(showing, 'show')
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
        const random = generator(seed)
        const kinds = new Set<string>()
        const before = showing.show(seed % 2 ? randomLibrary(random) : crowdedLibrary(random))
        const wanted = randomChange(random, before, kinds)
        try {
            rounds.mockClear()
            const delta = settleChange(before, wanted)
            const used = rounds.mock.calls.length
            const after = expectOnlyAsked(before, wanted, delta)
            // Every step of the way one name at a time, counting what is written.
            const slowly = settleOneByOne(before, wanted)
            const written = allWritten(before, after)
            expectSame(after, slowly.after)
            expectSame(written, slowly.written)
            if ([...written.keys()].some(id => !delta.records.some(r => r.id === id))) kinds.add('only an entry changed')
            if (slowly.rounds > 2) kinds.add('more than two rounds')
            if (used > 0 && used < slowly.rounds) kinds.add('several settled in one round')
        } catch (error) {
            throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : error}`)
        }
        kinds.forEach(kind => found.set(kind, (found.get(kind) ?? 0) + 1))
    }
    rounds.mockRestore()
    if (RUNS >= 2000) {
        expect([...found].filter(([, count]) => count < 30)).toEqual([])
    }
    expect(found.size).toBe(KINDS.length)
})

it('settles any samples of random libraries as they are shown', () => {
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
        const random = generator(seed)
        const before = showing.show(seed % 2 ? randomLibrary(random) : crowdedLibrary(random))
        const ids = shuffled(random, before.records.keys()).slice(0, 1 + random(3))
        try {
            const delta = settleAsShown(before, new Set(ids))
            expectOnlyAsked(before, [], delta)
            expectSame(delta.records, [])
            const {conflicts} = applied(before, delta)
            const left = [...conflicts.values()].filter(({id, copyOf = id}) => ids.includes(id) || ids.includes(copyOf)
                || ids.some(given => before.conflicts.get(given)?.copyOf === copyOf))
            expectSame(left, [])
            expectSame(applied(before, settleAsShown(before, new Set(before.records.keys()))).conflicts, new Map())
        } catch (error) {
            throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : error}`)
        }
    }
})
