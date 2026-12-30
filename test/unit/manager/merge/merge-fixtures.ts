import {createHash} from "node:crypto"
import {Rules} from "@/manager/holding/rules"
import {mergeSides, Side} from "@/manager/merge/merge"
import {settleAsShown, settleChange} from "@/manager/merge/settle"
import {ConflictEntry, Field, RulesWrite, SampleState, Shown, ShownDelta, ShownSamples, Write} from "@/manager/merge/types"
import {ChangeId, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {allWritten, applied, expectSame} from "./settle-fixtures"

/** A library as a machine has it, and the ordinary changes in its history. */
export interface State {
    readonly shown: Shown
    readonly seen: ReadonlySet<ChangeId>
}

interface Logged {
    readonly id: ChangeId
    readonly seen: ReadonlySet<ChangeId>
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    readonly written: ReadonlyMap<SampleId, ReadonlySet<Field>>
    /** The rules that it wrote, by machine; null if it removed them. */
    readonly rules: ReadonlyMap<string, Rules | null>
}

export const EMPTY: State = {shown: {records: new Map(), conflicts: new Map(), holdings: new Map()}, seen: new Set()}

/**
 * The changes of several machines. A machine's state is only a value: to let two machines part, change one state
 * twice. The sides of a merge are read from the log of the changes, as they will be from git's history.
 */
export function startHistory(name = '') {
    const log: Logged[] = []

    /** Notes an ordinary change, under the ID that a journal gave it or else under one that is made up. */
    function record(state: State, delta: ShownDelta, given?: ChangeId): State {
        // Like git's, these IDs say nothing of the order in which the changes were made.
        const id = given ?? createHash('sha1').update(`${name}\n${log.length}`).digest('hex')
        const shown = applied(state.shown, delta)
        const rules: Logged['rules'] = delta.holdings ?? new Map()
        log.push({id, seen: state.seen, records: shown.records, written: allWritten(state.shown, shown), rules})
        const seen = new Set([...state.seen, id])
        return {shown: {...shown, holdings: holdingsOf({seen})}, seen}
    }

    /** For each machine, its writes in a state that no other of them came after, the one with the highest ID first. */
    function lastRules({seen}: Pick<State, 'seen'>): ReadonlyMap<string, readonly RulesWrite[]> {
        const mine = log.filter(({id}) => seen.has(id))
        return new Map(mine.flatMap(({rules}) => [...rules.keys()]).map(machine => {
            const writes = mine.filter(({rules}) => rules.has(machine))
            return [machine, writes.filter(({id}) => !writes.some(later => later.seen.has(id)))
                .map(({id: change, rules}) => ({change, rules: rules.get(machine) ?? null}))
                .sort((a, b) => compare(b.change, a.change))]
        }))
    }

    /** The rules of each machine that ever wrote some, and the change that counts. */
    const rulesOf = (state: Pick<State, 'seen'>) => new Map([...lastRules(state)].map(([machine, [first]]) => [machine, first] as const))

    /** The machines whose rules the first has written without the other seeing it. */
    const writersOf = (state: State, other: State): ReadonlySet<string> => new Set(
        log.filter(({id}) => state.seen.has(id) && !other.seen.has(id)).flatMap(({rules}) => [...rules.keys()]))

    /** Whether the change that counts for some machine once two states are merged counted in neither. */
    function isNew(merged: State, ...sides: readonly State[]): boolean {
        const counting = sides.map(side => rulesOf(side))
        return [...rulesOf(merged)].some(([machine, {change}]) => counting.every(rules => rules.get(machine)?.change !== change))
    }

    /** The rules of each machine that has any, by the whole history. */
    function holdingsOf(state: Pick<State, 'seen'>): ReadonlyMap<string, Rules> {
        return new Map([...rulesOf(state)].flatMap(([machine, {rules}]) => rules === null ? [] : [[machine, rules] as const]))
    }

    /** What a state is to show, by the whole history. */
    const plainly = (state: State): Shown => ({...showPlainly(writesOf(state)), holdings: holdingsOf(state)})

    /** What only the first has. */
    function sideOf(state: State, other: State): Side {
        const own = log.filter(({id}) => state.seen.has(id) && !other.seen.has(id))
        const newest = new Map<SampleId, Map<Field, ChangeId>>()
        // From the oldest on, so that a newer change takes the place of an older one.
        for (const {id: change, written} of own) {
            for (const [id, fields] of written) {
                const changes = newest.get(id) ?? new Map<Field, ChangeId>()
                newest.set(id, changes)
                fields.forEach(field => changes.set(field, change))
            }
        }
        return {shown: state.shown, own: new Set(own.map(({id}) => id)), newest, holdings: lastRules(state)}
    }

    /**
     * For each sample and field that the first has written and the other has not seen, the changes that did so and
     * that no other of these came after. That is one, unless machines wrote the field without knowing of each other.
     */
    function latestOf(state: State, other: State): Map<SampleId, Map<Field, ReadonlySet<ChangeId>>> {
        const own = log.filter(({id}) => state.seen.has(id) && !other.seen.has(id))
        const latest = new Map<SampleId, Map<Field, ReadonlySet<ChangeId>>>()
        for (const {id: change, written} of own) {
            for (const [id, fields] of written) {
                const changes = latest.get(id) ?? new Map<Field, ReadonlySet<ChangeId>>()
                latest.set(id, changes)
                for (const field of fields) {
                    if (!own.some(later => later.seen.has(change) && later.written.get(id)?.has(field))) {
                        changes.set(field, new Set([...changes.get(field) ?? [], change]))
                    }
                }
            }
        }
        return latest
    }

    /** How often the first has written each field without the other seeing it: the highest count. */
    function mostWrites(state: State, other: State): number {
        const counts = new Map<string, number>([['', 0]])
        for (const {id: change, written} of log) {
            if (state.seen.has(change) && !other.seen.has(change)) {
                written.forEach((fields, id) => fields.forEach(field =>
                    counts.set(`${field} ${id}`, (counts.get(`${field} ${id}`) ?? 0) + 1)))
            }
        }
        return Math.max(...counts.values())
    }

    /** The writes that no later change has replaced, by the definition: from the whole history, without any merge. */
    function writesOf({seen}: State): PlainWrites {
        const mine = log.filter(({id}) => seen.has(id))
        const all: PlainWrites = new Map()
        for (const {id: change, records, written} of mine) {
            for (const [id, fields] of written) {
                const of = records.get(id)
                if (of === undefined) {
                    throw new Error(`No record of ${id}`)
                }
                const isLast = (field: Field) => fields.has(field)
                    && !mine.some(later => later.seen.has(change) && later.written.get(id)?.has(field))
                const sets = all.get(id) ?? {path: [], content: [], state: []}
                all.set(id, sets)
                if (isLast('path')) sets.path.push({value: of.path, change})
                if (isLast('content')) sets.content.push({value: of.content, change})
                if (isLast('state')) sets.state.push({value: of.deleted ? 'deleted' : 'live', change})
            }
        }
        return all
    }

    /** Merges both ways round, and compares the results with each other and with the whole history. */
    function merge(a: State, b: State): State {
        const [ours, theirs] = [sideOf(a, b), sideOf(b, a)]
        const shown = mergeSides(ours, theirs)
        const other = mergeSides(theirs, ours)
        expectSame([[...other.records], [...other.conflicts], other.holdings], [[...shown.records], [...shown.conflicts], shown.holdings])
        const merged = {shown, seen: new Set([...a.seen, ...b.seen])}
        expectSame(shown, plainly(merged))
        return merged
    }

    return {
        record, sideOf, latestOf, mostWrites, writesOf, writersOf, isNew, rulesOf, plainly, merge,
        hold: (state: State, machine: string, rules: Rules | null) =>
            record(state, {records: [], conflicts: new Map(), holdings: new Map([[machine, rules]])}),
        change: (state: State, ...wanted: readonly SampleRecord[]) => record(state, settleChange(state.shown, wanted)),
        settle: (state: State, ...ids: readonly SampleId[]) => record(state, settleAsShown(state.shown, new Set(ids))),
    }
}

export type PlainWrites = Map<SampleId, {
    readonly path: Write<LibraryPath>[]; readonly content: Write<Content>[]; readonly state: Write<SampleState>[]
}>

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
// Enough for the names in these tests, which are short and have no letters with more than two forms.
const plainKey = (path: string) => path.normalize('NFD').toLowerCase()
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')
const beside = (path: string, tag: string) => path.replace(/^(.*?)(\.[^./]*)?$/, `$1 (conflict ${tag})$2`)

/** The rules for what is shown, ported from the reference model, with nothing taken from the product's code. */
export function showPlainly(all: PlainWrites): ShownSamples {
    interface Item { id: SampleId; path: LibraryPath; content: Content; source?: SampleId }
    const records = new Map<SampleId, SampleRecord>()
    const conflicts = new Map<SampleId, ConflictEntry>()
    const items: Item[] = []
    const copies: Item[] = []
    const lives = (id: SampleId) => all.get(id)?.state.some(({value}) => value === 'live') === true
    for (const id of [...all.keys()].sort(compare)) {
        const writes = all.get(id)
        if (writes === undefined) continue
        const path = writes.path.map(({value}) => value).sort(compare)[0]
        const contents = writes.content.map(({value}) => value).sort((a, b) => compare(a.hash, b.hash))
            .filter(({hash}, n, sorted) => n === 0 || hash !== sorted[n - 1].hash)
        if (!lives(id)) {
            records.set(id, {id, path, content: contents[0], deleted: true})
            continue
        }
        items.push({id, path, content: contents[0]})
        for (const content of contents.slice(1)) {
            const isIt = (x: SampleId) => lives(x) && all.get(x)?.content.some(w => w.value.hash === content.hash)
            let copy = digest(`${id}\n${content.hash}`)
            while (all.has(copy) && !isIt(copy)) copy = digest(`${copy}\n${content.hash}`)
            if (!all.has(copy)) {
                copies.push({id: copy, path: beside(path, content.hash.slice(0, 8)), content, source: id})
            }
        }
    }
    items.push(...copies.sort((a, b) => compare(a.id, b.id)))
    const folders = new Set(items.flatMap(({path}) => plainKey(path).split('/').slice(0, -1)
        .map((_, n, parts) => parts.slice(0, n + 1).join('/'))))
    const used = new Set([...folders, ...items.map(({path}) => plainKey(path))])
    const keepers = new Map<string, Item>()
    const sameAs = new Map<SampleId, SampleId>()
    for (const item of items) {
        const {id, path, content, source} = item
        const keeper = keepers.get(plainKey(path))
        if (keeper && !source && keeper.content.hash === content.hash) {
            sameAs.set(id, keeper.id)
            records.set(id, {id, path, content, deleted: true})
            continue
        }
        if (!keeper) keepers.set(plainKey(path), item)
        let name = path
        if (keeper || folders.has(plainKey(path))) {
            name = beside(path, id.slice(0, 8))
            for (let n = 0; used.has(plainKey(name)); n++) name = beside(path, n ? `${id}-${n}` : id)
            used.add(plainKey(name))
        }
        records.set(id, {id, path: name, content, deleted: false})
        if (source) conflicts.set(id, {id, copyOf: source})
    }
    for (const [id, writes] of all) {
        const record = records.get(id)
        const lines = <T>(set: readonly Write<T>[]): readonly Write<T>[] => set.length > 1
            ? [...set].sort((a, b) => compare(`${a.change}`, `${b.change}`)) : [{value: set[0].value, change: null}]
        const same = sameAs.get(id)
        const entry: ConflictEntry = {
            id,
            ...same ? {sameAs: same} : {},
            ...writes.path.length > 1 || writes.path[0].value !== record?.path ? {path: lines(writes.path)} : {},
            ...writes.content.length > 1 ? {content: lines(writes.content)} : {},
            ...writes.state.length > 1 || (writes.state[0].value === 'deleted') !== record?.deleted
                ? {state: lines(writes.state)} : {},
        }
        if (Object.keys(entry).length > 1) conflicts.set(id, entry)
    }
    return {records, conflicts}
}
