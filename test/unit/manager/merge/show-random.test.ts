import {isDeepStrictEqual} from "node:util"
import {parseConflict, serializeConflict} from "@/manager/conflict-record"
import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {show} from "@/manager/merge/show"
import {SampleState, SampleWrites, Shown, Write} from "@/manager/merge/types"
import {readWrites} from "@/manager/merge/writes"
import {ancestors, findClashes, pathKey} from "@/manager/paths"
import {parseRecord, serializeRecord} from "@/manager/record"
import {Content, LibraryPath, SampleId} from "@/manager/types"
import {HIGH, LOW, MIDDLE, sample} from "./show-fixtures"

const LIBRARIES = 2000

/** A small seeded generator (mulberry32), so that a failure can be run again. */
function generator(seed: number): (below: number) => number {
    let state = seed
    return below => {
        state = (state + 0x6D2B79F5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
    }
}

type Random = (below: number) => number
type Library = Map<SampleId, SampleWrites>

function pick<T>(random: Random, items: readonly T[]): T {
    return items[random(items.length)]
}

function shuffled<T>(random: Random, items: Iterable<T>): T[] {
    return [...items].map(item => ({item, at: random(1e9)})).sort((a, b) => a.at - b.at).map(({item}) => item)
}

const LONG = 'a'.repeat(249)
const PATHS = ['k.wav', 'K.wav', 'Café.wav', 'CAFÉ.wav', 'Cafe.wav', 'straße', 'STRASSE', 'D', 'D/a.wav', 'd/A.wav',
    'É/a.wav', 'é', 'D/a.wav/x', `${LONG}1.wav`, `${LONG}2.wav`]
// Two with the same first digits.
const CONTENTS: readonly Content[] = [LOW, MIDDLE, HIGH, {hash: HIGH.hash.replace(/0$/, '1'), size: 13}]
// Several share their first digits, so that short names clash.
const IDS = Array.from({length: 9}, (_, n) => `${`${n % 4}`.repeat(8)}-0000-4000-8000-00000000000${n}`)

function randomWrites<T>(random: Random, value: () => T): readonly Write<T>[] {
    const count = random(3) ? 1 : 2 + random(2)
    const changes = shuffled(random, ['1', '2', '3', '4', '5']).slice(0, count)
    // The change of a lone write may be known or not.
    return changes.map(digit => ({value: value(), change: count === 1 && random(2) ? null : digit.repeat(40)}))
}

/** A path, or a name that a conflict could be given, spelled in one way or another. */
function randomPath(random: Random, paths: readonly LibraryPath[], ids: readonly SampleId[]): LibraryPath {
    const chosen = pick(random, paths)
    const path = random(4) ? chosen : chosen.toUpperCase()
    if (random(5)) {
        return path
    }
    const id = pick(random, ids)
    const tags = [id.slice(0, 8), id, `${id}-1`, pick(random, CONTENTS).hash.slice(0, 8)]
    const name = conflictName(path, pick(random, tags))
    return [name, name.toUpperCase().normalize('NFC'), `${name}/x.wav`][random(3)]
}

function randomLibrary(random: Random): Library {
    const ids = shuffled(random, IDS).slice(0, 1 + random(IDS.length))
    // Few paths, so that several samples want the same.
    const paths = shuffled(random, PATHS).slice(0, 1 + random(5))
    // Samples with the ID that a copy of another would have.
    for (let n = random(3); n > 0; n--) {
        ids.push(copyId(pick(random, ids), pick(random, CONTENTS).hash))
    }
    const library: Library = new Map([...new Set(ids)].map(id => [id, {
        path: randomWrites(random, () => randomPath(random, paths, ids)),
        content: randomWrites(random, () => pick(random, CONTENTS)),
        state: randomWrites(random, (): SampleState => random(4) ? 'live' : 'deleted'),
    }]))
    // Now and then every name that one sample would be given first is taken.
    if (random(4) === 0) {
        const id = pick(random, ids)
        const path = pick(random, paths)
        for (const [n, tag] of [id.slice(0, 8), id, `${id}-1`].slice(0, 2 + random(2)).entries()) {
            const name = conflictName(path, tag)
            library.set(`ffffffff-0000-4000-8000-00000000000${n}`, sample(
                {path: random(2) ? name : name.toUpperCase(), content: pick(random, CONTENTS)}))
        }
    }
    return library
}

/** The writes in the order of their changes, and a lone one without its change. */
function normal<T>(writes: readonly Write<T>[]): readonly Write<T>[] {
    return writes.length === 1 ? [{value: writes[0].value, change: null}]
        : [...writes].sort((a, b) => `${a.change}` < `${b.change}` ? -1 : 1)
}

function normalLibrary(library: Library): Library {
    return new Map([...library].map(([id, {path, content, state}]) =>
        [id, {path: normal(path), content: normal(content), state: normal(state)}]))
}

const isLive = ({state}: SampleWrites) => state.some(({value}) => value === 'live')
const lowest = (values: readonly string[]) => [...values].sort()[0]

/** Which kinds of conflict a library shows, told from the outside. */
function kindsOf(library: Library, {records, conflicts}: Shown): Set<string> {
    const kinds = new Set<string>()
    const wants = [...library.values()].filter(isLive).map(({path}) => lowest(path.map(w => w.value)))
    const folders = new Set(wants.flatMap(path => ancestors(pathKey(path))))
    if (wants.some(a => wants.some(b => a !== b && pathKey(a) === pathKey(b)))) {
        kinds.add('names that differ only in case')
        if (wants.some(a => /[é]/i.test(a) && wants.some(b => a !== b && pathKey(a) === pathKey(b)))) {
            kinds.add('accented names that differ only in case')
        }
    }
    for (const [id, entry] of conflicts) {
        const path = records.get(id)?.path ?? ''
        const writes = library.get(id)
        if (entry.sameAs !== undefined) kinds.add('identical at one path')
        if (writes === undefined) {
            kinds.add('copy')
            const source = entry.copyOf ?? ''
            const hash = records.get(id)?.content.hash ?? ''
            if (id !== copyId(source, hash)) kinds.add('copy with an ID derived again')
            const name = lowest(library.get(source)?.path.map(w => w.value) ?? [])
            if (path !== conflictName(name, hash.slice(0, 8))) kinds.add('copy renamed')
            continue
        }
        if (writes.path.length > 1) kinds.add('several paths')
        if (writes.content.length > 1) kinds.add('several contents')
        if (writes.state.some(w => w.value === 'live') && writes.state.some(w => w.value === 'deleted')) {
            kinds.add('live and deleted')
        }
        const want = lowest(writes.path.map(w => w.value))
        if (path !== want) {
            kinds.add(folders.has(pathKey(want)) ? 'file where a folder is needed' : 'contested name')
            if (path === conflictName(want, id)) kinds.add('name with the full ID')
            if (/-[0-9]+\)[^)]*$/.test(path) && path !== conflictName(want, id)) kinds.add('numbered name')
            if (want.startsWith(LONG)) kinds.add('shortened name')
        }
    }
    for (const [id, writes] of library) {
        for (const {value: {hash}} of isLive(writes) ? writes.content : []) {
            const real = library.get(copyId(id, hash))
            if (hash !== records.get(id)?.content.hash && real && isLive(real)
                && real.content.some(w => w.value.hash === hash)) {
                kinds.add('copy that is a real sample')
            }
        }
    }
    return kinds
}

const EVERY_KIND = ['names that differ only in case', 'accented names that differ only in case', 'identical at one path',
    'copy', 'copy with an ID derived again', 'copy renamed', 'copy that is a real sample', 'several paths',
    'several contents', 'live and deleted', 'file where a folder is needed', 'contested name', 'name with the full ID',
    'numbered name', 'shortened name']

function eachLibrary(check: (seed: number, random: Random, library: Library) => void): void {
    for (let seed = 1; seed <= LIBRARIES; seed++) {
        const random = generator(seed)
        check(seed, random, randomLibrary(random))
    }
}

it('reads back exactly the writes it was given: readWrites(show(x)) equals x', () => {
    const found = new Map(EVERY_KIND.map(kind => [kind, 0]))
    eachLibrary((seed, _, library) => {
        const result = show(library)
        // Much faster than toEqual, which then says what differs.
        if (!isDeepStrictEqual(readWrites(result), normalLibrary(library))) {
            expect({seed, writes: readWrites(result)}).toEqual({seed, writes: normalLibrary(library)})
        }
        kindsOf(library, result).forEach(kind => found.set(kind, (found.get(kind) ?? 0) + 1))
    })
    // The test is worth something only if it reaches every kind of conflict.
    expect([...found].filter(([, count]) => count < 30)).toEqual([])
    expect(found.size).toBe(EVERY_KIND.length)
})

it('gives equal results for any order of the map and of the writes', () => {
    eachLibrary((seed, random, library) => {
        const other: Library = new Map(shuffled(random, library).map(([id, {path, content, state}]) => [id,
            {path: shuffled(random, path), content: shuffled(random, content), state: shuffled(random, state)}]))
        const [a, b] = [show(library), show(other)]
        // In the same order too.
        expect({seed, isSame: isDeepStrictEqual([[...a.records], [...a.conflicts]], [[...b.records], [...b.conflicts]])})
            .toEqual({seed, isSame: true})
    })
})

/** Whether a content of a live sample is where it belongs: in the sample, in its own copy, or in the real sample that is. */
function isHeard(library: Library, {records, conflicts}: Shown, id: SampleId, hash: string): boolean {
    const shown = records.get(id)
    if (shown?.content.hash === hash) {
        // One that is shown as deleted has its content in the sample it points to.
        const at = shown.deleted ? records.get(conflicts.get(id)?.sameAs ?? '') : shown
        return at !== undefined && !at.deleted && at.content.hash === hash
    }
    let copy = copyId(id, hash)
    for (let real = library.get(copy); real !== undefined; real = library.get(copy)) {
        if (isLive(real) && real.content.some(w => w.value.hash === hash)) {
            return true             // Where that sample has it is checked for that sample.
        }
        copy = copyId(copy, hash)
    }
    const record = records.get(copy)
    return record !== undefined && !record.deleted && record.content.hash === hash
        && conflicts.get(copy)?.copyOf === id
}

it('shows no two samples in one place and all the audio, in names and entries that the journal accepts', () => {
    eachLibrary((seed, _, library) => {
        const result = show(library)
        const {records, conflicts} = result
        const unheard = [...library].flatMap(([id, writes]) => isLive(writes)
            ? writes.content.map(w => w.value.hash).filter(hash => !isHeard(library, result, id, hash)) : [])
        const tooLong = [...records.values()].flatMap(r => r.path.split('/'))
            .filter(name => Buffer.byteLength(name.normalize('NFD')) > 255)
        const refused = [...records.values()].filter(r =>
            !isDeepStrictEqual(parseRecord(r.id, serializeRecord(r)), r)).map(r => r.id)
        for (const [id, entry] of conflicts) {
            if (!isDeepStrictEqual(parseConflict(id, serializeConflict(entry)), entry)) {
                refused.push(id)
            }
        }
        expect({seed, clashes: findClashes(records.values()), unheard, tooLong, refused})
            .toEqual({seed, clashes: [], unheard: [], tooLong: [], refused: []})
    })
})

it('writes an entry exactly where a record does not tell the writes, with only those fields', () => {
    eachLibrary((seed, _, library) => {
        const {records, conflicts} = show(library)
        for (const [id, record] of records) {
            const {id: _id, copyOf, sameAs, ...fields} = conflicts.get(id) ?? {id}
            const writes = library.get(id)
            const expected = writes === undefined ? [] : [
                ...writes.path.length > 1 || writes.path[0].value !== record.path ? ['path'] : [],
                ...writes.content.length > 1 ? ['content'] : [],
                ...writes.state.length > 1 || (writes.state[0].value === 'deleted') !== record.deleted ? ['state'] : [],
            ]
            const isNeeded = expected.length > 0 || writes === undefined || sameAs !== undefined
            expect({seed, id, fields: Object.keys(fields), isCopy: copyOf !== undefined, has: conflicts.has(id)})
                .toEqual({seed, id, fields: expected, isCopy: writes === undefined, has: isNeeded})
        }
    })
})
