import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {mergeSides, Side} from "@/manager/merge/merge"
import {ConflictEntry, Field, Shown} from "@/manager/merge/types"
import {Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {EMPTY, startHistory, State} from "./merge-fixtures"
import {C1, HIGH, LOW, MIDDLE} from "./show-fixtures"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'
/** The copy of S that shows HIGH. */
const COPY = copyId(S, HIGH.hash)
const COPY_NAME = conflictName('k.wav', HIGH.hash.slice(0, 8))

function added(id: SampleId, path: LibraryPath, content: Content = LOW): SampleRecord {
    return {id, path, content, deleted: false}
}

/** The record as the owner sees it, with something altered. */
function but({shown}: State, id: SampleId, altered: Partial<SampleRecord>): SampleRecord {
    const record = shown.records.get(id)
    if (record === undefined) {
        throw new Error(`No record ${id}`)
    }
    return {...record, ...altered}
}

/** The live samples: where each is, and what it holds. */
function live({shown}: State): Record<LibraryPath, SampleId> {
    return Object.fromEntries([...shown.records.values()].filter(r => !r.deleted).map(r => [r.path, r.id]))
}

function entries({shown}: State) {
    return [...shown.conflicts.values()]
}

const change = (state: State) => [...state.seen][state.seen.size - 1]
const byChange = <T>(...writes: readonly {value: T, change: string}[]) =>
    [...writes].sort((a, b) => a.change < b.change ? -1 : 1)

// `merge` always merges both ways round, and compares the results with each other and with the whole history.
const {change: make, merge, settle, sideOf} = startHistory()
const start = make(EMPTY, added(S, 'k.wav'))

describe('each kind of conflict', () => {
    it('keeps both when one sample is edited on two machines', () => {
        const [a, b] = [make(start, but(start, S, {content: HIGH})), make(start, but(start, S, {content: MIDDLE}))]
        const merged = merge(a, b)
        expect(merged.shown.records).toEqual(new Map([
            [S, added(S, 'k.wav', MIDDLE)], [COPY, added(COPY, COPY_NAME, HIGH)],
        ]))
        expect(merged.shown.conflicts).toEqual(new Map([
            [S, expect.objectContaining({
                id: S, content: byChange({value: HIGH, change: change(a)}, {value: MIDDLE, change: change(b)}),
            })],
            [COPY, {id: COPY, copyOf: S}],
        ]))
    })

    it('renames one of two different samples at the same path', () => {
        const merged = merge(make(start, added(T, 'n.wav')), make(start, added(U, 'N.wav', HIGH)))
        expect(live(merged)).toEqual({'k.wav': S, 'n.wav': T, 'N (conflict cccccccc).wav': U})
        expect(entries(merged)).toEqual([{id: U, path: [{value: 'N.wav', change: null}]}])
    })

    it('treats two identical samples at the same path as one', () => {
        const merged = merge(make(start, added(T, 'n.wav')), make(start, added(U, 'n.wav')))
        expect(live(merged)).toEqual({'k.wav': S, 'n.wav': T})
        expect(entries(merged)).toEqual([{id: U, sameAs: T, state: [{value: 'live', change: null}]}])
    })

    it('keeps an edit when the sample is deleted on the other machine', () => {
        const [a, b] = [make(start, but(start, S, {content: HIGH})), make(start, but(start, S, {deleted: true}))]
        const merged = merge(a, b)
        expect(merged.shown.records).toEqual(new Map([[S, added(S, 'k.wav', HIGH)]]))
        expect(entries(merged)).toEqual([
            {id: S, state: byChange({value: 'live', change: change(a)}, {value: 'deleted', change: change(b)})},
        ])
    })

    it('uses one place, and keeps the other in the entry, when a sample is moved to two', () => {
        const [a, b] = [make(start, but(start, S, {path: 'z.wav'})), make(start, but(start, S, {path: 'b.wav'}))]
        const merged = merge(a, b)
        expect(live(merged)).toEqual({'b.wav': S})
        expect(entries(merged)).toEqual([
            {id: S, path: byChange({value: 'z.wav', change: change(a)}, {value: 'b.wav', change: change(b)})},
        ])
    })
})

it('merges a rename on one side with an edit on the other, without a conflict', () => {
    const merged = merge(make(start, but(start, S, {path: 'new.wav'})), make(start, but(start, S, {content: HIGH})))
    expect(merged.shown).toEqual({records: new Map([[S, added(S, 'new.wav', HIGH)]]), conflicts: new Map(), holdings: new Map()})
})

it('deletes a folder but keeps the one sample that was edited elsewhere', () => {
    const folder = make(EMPTY, added(S, 'D/a.wav'), added(T, 'D/b.wav'), added(U, 'D/c.wav'))
    const deleted = make(folder, ...[S, T, U].map(id => but(folder, id, {deleted: true})))
    const merged = merge(deleted, make(folder, but(folder, T, {content: HIGH})))
    expect(live(merged)).toEqual({'D/b.wav': T})
    expect(merged.shown.records.get(T)?.content).toEqual(HIGH)
    expect(entries(merged).map(({id}) => id)).toEqual([T])
})

describe('a conflict that was settled', () => {
    const a = make(start, but(start, S, {content: HIGH}))
    const b = make(start, but(start, S, {content: MIDDLE}))
    const conflicted = merge(a, b)
    const settled = settle(conflicted, S)

    it('does not bring back a settled conflict when a machine that never saw it settled merges', () => {
        expect(entries(settled)).toEqual([])
        expect(settled.shown.records).toEqual(conflicted.shown.records)
        for (const old of [start, a, b, conflicted]) {
            expect(merge(settled, old).shown).toEqual(settled.shown)
        }
        const elsewhere = merge(settled, make(conflicted, added(T, 't.wav')))
        expect(entries(elsewhere)).toEqual([])
        expect(live(elsewhere)).toEqual({'k.wav': S, [COPY_NAME]: COPY, 't.wav': T})
    })

    it('makes one copy, not two, when two machines settle the same conflict', () => {
        const merged = merge(settled, settle(conflicted, COPY))
        expect(merged.shown.records).toEqual(conflicted.shown.records)
        expect(entries(merged).some(({copyOf}) => copyOf !== undefined)).toBe(false)
        // Also when each settles it by a change of its own. Both then give the copy a path, and the smaller is used.
        const other = merge(make(conflicted, but(conflicted, S, {path: 'new.wav'})),
            make(conflicted, but(conflicted, COPY, {path: 'mine.wav'})))
        expect(live(other)).toEqual({'new.wav': S, [COPY_NAME]: COPY})
        expect(other.shown.conflicts.get(COPY)?.path?.map(({value}) => value).sort()).toEqual([COPY_NAME, 'mine.wav'])
    })

    it('gives the same result when merged again', () => {
        for (const again of [a, b, start, conflicted, merge(b, a)]) {
            expect(merge(conflicted, again).shown).toEqual(conflicted.shown)
        }
    })

    it('keeps a settled conflict settled when another machine writes the content it was settled to', () => {
        const merged = merge(settled, make(a, but(a, S, {content: MIDDLE})))
        expect(merged.shown.records).toEqual(settled.shown.records)
        expect(entries(merged).some(({copyOf}) => copyOf !== undefined)).toBe(false)
    })

    it('does not bring back the version not chosen (rm and mv) when machines from before the choice merge', () => {
        const chosen = make(conflicted, but(conflicted, S, {deleted: true}), but(conflicted, COPY, {path: 'k.wav'}))
        expect(live(chosen)).toEqual({'k.wav': COPY})
        for (const old of [start, a, b, conflicted]) {
            expect(merge(chosen, old).shown).toEqual(chosen.shown)
        }
        const late = merge(merge(chosen, make(a, added(T, 't.wav'))), make(b, added(U, 'u.wav')))
        expect(live(late)).toEqual({'k.wav': COPY, 't.wav': T, 'u.wav': U})
        expect(entries(late)).toEqual([])
    })
})

describe('a conflict that both sides have, and have each written since', () => {
    const a = make(start, but(start, S, {content: HIGH}))
    const b = make(start, but(start, S, {content: MIDDLE}))
    const conflicted = merge(a, b)
    const third = make(start, but(start, S, {content: {hash: '7'.repeat(64), size: 1}}))
    const fourth = make(start, but(start, S, {content: {hash: '8'.repeat(64), size: 1}}))
    const changesIn = ({shown}: State) => shown.conflicts.get(S)?.content?.map(w => w.change)

    it('keeps the writes that both still have, and those of each', () => {
        const merged = merge(merge(conflicted, third), merge(conflicted, fourth))
        expect(changesIn(merged)).toEqual([a, b, third, fourth].map(change).sort())
        expect(Object.keys(live(merged))).toHaveLength(4)
    })

    it('leaves out the writes that one side has replaced', () => {
        const settled = settle(conflicted, S)
        const merged = merge(settled, merge(conflicted, third))
        expect(changesIn(merged)).toEqual([settled, third].map(change).sort())
    })
})

describe('sides that contradict each other', () => {
    const a = make(start, but(start, S, {content: HIGH}))
    const b = make(start, but(start, S, {content: MIDDLE}))
    const conflicted = merge(a, b)
    const c = make(start, but(start, S, {content: LOW}), added(T, 't.wav'))
    const edited = make(c, but(c, S, {content: {...LOW, hash: '7'.repeat(64)}}))

    function expectRefused(ours: Side, theirs: Side): void {
        for (const [x, y] of [[ours, theirs], [theirs, ours]]) {
            expect(() => mergeSides(x, y)).toThrow(expect.objectContaining({code: 'BAD_RECORD', details: [S]}))
        }
    }

    const newest = (field: Field, id: string) => new Map([[S, new Map([[field, id]])]])
    /** What the state shows, but with other writes of S's content in its entry. */
    const withContent = ({shown}: State, content: ConflictEntry['content']): Shown => ({
        ...shown, conflicts: new Map([...shown.conflicts, [S, {...shown.conflicts.get(S), id: S, content}] as const]),
    })

    it('accepts them as they are', () => {
        expect(live(merge(conflicted, edited))['k.wav']).toBe(S)
    })

    it('refuses a newest change that its side does not have', () => {
        expectRefused({...sideOf(a, b), newest: newest('content', C1)}, sideOf(b, a))
        expectRefused({...sideOf(a, b), own: new Set()}, sideOf(b, a))
    })

    it('refuses a change that both sides are said to have alone', () => {
        const side = sideOf(a, b)
        expectRefused(side, {...side, shown: b.shown})
    })

    it('refuses an entry with a change that only the other side has', () => {
        const [ours, theirs] = [sideOf(conflicted, edited), sideOf(edited, conflicted)]
        expectRefused(ours, {...theirs, own: new Set([...theirs.own, change(a)])})
    })

    it('refuses an entry whose changes do not fit the fields that the side has written', () => {
        const [ours, theirs] = [sideOf(conflicted, edited), sideOf(edited, conflicted)]
        expectRefused({...ours, newest: new Map()}, theirs)
        expectRefused({...ours, own: new Set()}, theirs)
    })

    it('refuses a field that differs though neither side is said to have written it', () => {
        expectRefused({...sideOf(a, start), newest: new Map()}, sideOf(start, a))
    })

    describe('when neither side is said to have written a field that both have several writes of', () => {
        const side: Side = {shown: conflicted.shown, own: new Set(), newest: new Map(), holdings: new Map()}
        const writes = conflicted.shown.conflicts.get(S)?.content ?? []
        const withWrites = (content: typeof writes): Side => ({...side, shown: withContent(conflicted, content)})

        it('accepts the same writes', () => {
            expect(writes).toHaveLength(2)
            expect(mergeSides(side, withWrites(writes))).toEqual(conflicted.shown)
        })

        it('refuses equal values under different changes', () => {
            const last = writes[1].change ?? ''
            // Differs in its last digit only, so that the order stays the same.
            const other = `${last.slice(0, -1)}${last.endsWith('0') ? '1' : '0'}`
            expectRefused(side, withWrites([writes[0], {...writes[1], change: other}]))
        })

        it('refuses one write more', () => {
            expectRefused(side, withWrites([...writes, {value: LOW, change: 'f'.repeat(40)}]))
        })
    })

    describe('when only one side is said to have written a field', () => {
        const third = make(start, but(start, S, {content: {hash: '7'.repeat(64), size: 1}}))
        const more = merge(conflicted, third)
        /** The side of one that has three writes, of which only the last is its own. */
        const theirs = sideOf(more, conflicted)

        it('accepts older writes that the other has too', () => {
            expect(mergeSides(sideOf(conflicted, more), theirs)).toEqual(more.shown)
            // Here the other's only write is the older one.
            const one = merge(a, b)
            expect(mergeSides(sideOf(a, one), sideOf(one, a))).toEqual(one.shown)
        })

        it('refuses an older write that the other lacks, or has with another value', () => {
            const ours = sideOf(conflicted, more)
            const content = conflicted.shown.conflicts.get(S)?.content ?? []
            const altered = [
                content.map(w => w.change === change(a) ? {...w, change: C1} : w),
                content.map(w => w.change === change(a) ? {...w, value: LOW} : w),
            ]
            for (const given of altered) {
                expectRefused({...ours, shown: withContent(conflicted, given)}, theirs)
            }
        })

        it('refuses two older writes, or one of another value, where the other has a lone write', () => {
            const none = {own: new Set<string>(), newest: new Map(), holdings: new Map()}
            expectRefused({...none, shown: a.shown}, theirs)
            const equal = more.shown.conflicts.get(S)?.content?.map(write => ({...write, value: HIGH}))
            expectRefused({...none, shown: a.shown}, {...theirs, shown: withContent(more, equal)})
            expectRefused({...none, shown: start.shown}, sideOf(conflicted, a))
        })
    })

    it('refuses a newest change of a sample that its side does not have', () => {
        const [ours, theirs] = [sideOf(a, b), sideOf(b, a)]
        for (const id of [T, COPY]) {
            const extra = new Map([...ours.newest, [id, new Map([['path' as const, change(a)]])] as const])
            for (const [x, y] of [[{...ours, newest: extra}, theirs], [theirs, {...ours, newest: extra}]]) {
                expect(() => mergeSides(x, y)).toThrow(expect.objectContaining({code: 'BAD_RECORD', details: [id]}))
            }
        }
    })

    it('refuses a newest change that its side does not have, also where only that side wrote the field', () => {
        expectRefused({...sideOf(a, start), newest: newest('content', C1)}, sideOf(start, a))
    })

    it('refuses a sample that only one side has and is not said to have made', () => {
        const [ours, theirs] = [sideOf(start, EMPTY), sideOf(EMPTY, start)]
        expectRefused({...ours, newest: new Map()}, theirs)
        expectRefused({...ours, newest: newest('path', change(start))}, theirs)
    })

    it('refuses two values for one change', () => {
        // Both have the conflict, and each has since added a competing edit to it.
        const third = make(start, but(start, S, {content: {hash: '7'.repeat(64), size: 1}}))
        const fourth = make(start, but(start, S, {content: {hash: '8'.repeat(64), size: 1}}))
        const [x, y] = [merge(conflicted, third), merge(conflicted, fourth)]
        const [ours, theirs] = [sideOf(x, y), sideOf(y, x)]
        const altered = y.shown.conflicts.get(S)?.content?.map(w => w.change === change(a) ? {...w, value: LOW} : w)
        expectRefused(ours, {...theirs, shown: withContent(y, altered)})
    })
})
