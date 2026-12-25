import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {settleAsShown, settleChange} from "@/manager/merge/settle"
import * as showing from "@/manager/merge/show"
import {SampleWrites, Shown} from "@/manager/merge/types"
import {readWrites, writtenFields} from "@/manager/merge/writes"
import {rebase} from "@/manager/paths"
import {SampleId, SampleRecord} from "@/manager/types"
import {allWritten, changed, expectOnlyAsked, expectSame, settleOneByOne} from "./settle-fixtures"
import {C1, C2, C3, HIGH, LOW, MIDDLE, sample} from "./show-fixtures"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'
const V = 'dddddddd-0000-4000-8000-000000000004'
const EVERY = ['content', 'path', 'state']
const COPY = copyId(S, HIGH.hash)

function library(samples: Record<SampleId, SampleWrites>): Shown {
    return showing.show(new Map(Object.entries(samples)))
}

function recordOf({records}: Shown, id: SampleId): SampleRecord {
    const record = records.get(id)
    if (record === undefined) {
        throw new Error(`No record ${id}`)
    }
    return record
}

/** The record with something altered. */
function but(shown: Shown, id: SampleId, altered: Partial<SampleRecord>): SampleRecord {
    return {...recordOf(shown, id), ...altered}
}

const editedTwice = sample({path: 'Drums/k.wav', content: [[C1, LOW], [C2, HIGH]]})

describe('a sample edited twice', () => {
    const before = library({[S]: editedTwice, [T]: sample({path: 'Drums/t.wav'})})

    it('moves a conflicted sample and its copy together', () => {
        const moved = [S, COPY].map(id => but(before, id, {path: rebase(recordOf(before, id).path, 'Drums', 'Kicks')}))
        const {after, written} = changed(before, ...moved)
        expect(recordOf(after, COPY).path).toBe(`Kicks/k (conflict ${HIGH.hash.slice(0, 8)}).wav`)
        expect(after.conflicts.size).toBe(0)
        expect([...readWrites(after).keys()].sort()).toEqual([S, T, COPY].sort())
        expect([S, T, COPY].map(written)).toEqual([EVERY, [], EVERY])
    })

    it('makes the copy a sample of its own when the original is edited', () => {
        const {after, delta, written} = changed(before, but(before, S, {content: MIDDLE}))
        expect(after.conflicts.size).toBe(0)
        expect(readWrites(after).get(COPY)).toEqual(sample({path: recordOf(before, COPY).path, content: HIGH}))
        expect(delta.records).toEqual([but(before, S, {content: MIDDLE})])
        expect(delta.conflicts).toEqual(new Map([[S, null], [COPY, null]]))
        expect([S, COPY].map(written)).toEqual([['content', 'state'], EVERY])
    })

    it.each<[string, Partial<SampleRecord>]>([
        ['moved', {path: 'mine.wav'}], ['edited', {content: MIDDLE}], ['deleted', {deleted: true}],
        ['edited to what the original is', {content: LOW}],
    ])('makes the copy a sample of its own when the copy is moved, edited or deleted: %s', (_, altered) => {
        const {after, written} = changed(before, but(before, COPY, altered))
        expect(after.conflicts.size).toBe(0)
        expect(readWrites(after).has(COPY)).toBe(true)
        // The content of the original is written though the owner sees no change in it.
        expect([S, COPY].map(written)).toEqual([['content', 'state'], EVERY])
    })

    it('keeps the copy when the original is moved or deleted', () => {
        for (const altered of [{path: 'k.wav'}, {deleted: true}]) {
            const {after} = changed(before, but(before, S, altered))
            expect(recordOf(after, COPY)).toEqual(recordOf(before, COPY))
            expect(after.conflicts.size).toBe(0)
        }
    })

    it('shows no content that was out of sight when a sample deleted on both sides is brought back', () => {
        const dead = library({[S]: {...editedTwice, state: [{value: 'deleted', change: C1}, {value: 'deleted', change: C2}]}})
        expect(dead.records.size).toBe(1)
        const {after, written} = changed(dead, but(dead, S, {deleted: false}))
        expect(after.conflicts.size).toBe(0)
        expect(written(S)).toEqual(['content', 'state'])
    })

    it('makes a copy real when the sample that had its ID comes back', () => {
        const again = copyId(COPY, HIGH.hash)
        const taken = library({[S]: editedTwice, [COPY]: sample({path: 'mine.wav', content: HIGH, state: 'deleted'})})
        expect(taken.conflicts.get(again)).toEqual({id: again, copyOf: S})
        const {after, written} = changed(taken, but(taken, COPY, {deleted: false}))
        expect(after.conflicts.size).toBe(0)
        expect([S, COPY, again].map(written)).toEqual([['content', 'state'], ['state'], EVERY])
    })

    it('makes no new copy when the sample that counted as the copy is edited', () => {
        const real = library({[S]: editedTwice, [COPY]: sample({path: 'mine.wav', content: HIGH})})
        const {after, written} = changed(real, but(real, COPY, {content: MIDDLE}))
        expect(after.conflicts.size).toBe(0)
        expect([S, COPY].map(written)).toEqual([['content', 'state'], ['content', 'state']])
    })
})

describe('a contested name', () => {
    it('leaves a renamed sample its name when the holder of the contested name is deleted', () => {
        const before = library({[S]: sample({path: 'k.wav'}), [T]: sample({path: 'k.wav', content: HIGH})})
        const {after, delta, written} = changed(before, but(before, S, {deleted: true}))
        expect(recordOf(after, T).path).toBe('k (conflict bbbbbbbb).wav')
        expect(delta).toEqual({records: [but(before, S, {deleted: true})], conflicts: new Map([[T, null]])})
        expect([S, T].map(written)).toEqual([['state'], ['path']])
    })

    it('leaves the others contesting when a sample that is not the holder is moved', () => {
        const before = library({
            [S]: sample({path: 'k.wav'}), [T]: sample({path: 'k.wav', content: HIGH}),
            [U]: sample({path: 'k.wav', content: MIDDLE}),
        })
        const {after, written} = changed(before, but(before, T, {path: 't.wav'}))
        expect([...after.conflicts.keys()]).toEqual([U])
        expect([S, T, U].map(written)).toEqual([[], ['path'], []])
    })

    it('leaves a file its name when the folder in its way goes', () => {
        const before = library({[S]: sample({path: 'Drums'}), [T]: sample({path: 'Drums/a.wav'})})
        const {after, written} = changed(before, but(before, T, {deleted: true}))
        expect(recordOf(after, S).path).toBe('Drums (conflict aaaaaaaa)')
        expect([S, T].map(written)).toEqual([['path'], ['state']])
    })

    it.each<[string, Partial<SampleRecord>]>([
        ['edited', {content: HIGH}], ['moved', {path: 'x.wav'}], ['deleted', {deleted: true}],
    ])('leaves an identical sample deleted when the one shown for it is edited, moved or deleted: %s', (_, altered) => {
        const before = library({[S]: sample({path: 'k.wav'}), [T]: sample({path: 'k.wav'})})
        const {after, written} = changed(before, but(before, S, altered))
        expect(recordOf(after, T).deleted).toBe(true)
        expect(after.conflicts.size).toBe(0)
        expect(written(T)).toEqual(['state'])
    })

    it('counts the state as written when an identical sample is brought back elsewhere', () => {
        const before = library({[S]: sample({path: 'k.wav'}), [T]: sample({path: 'k.wav'})})
        const {after, written} = changed(before, but(before, T, {path: 'x.wav', deleted: false}))
        expect(after.conflicts.size).toBe(0)
        expect([S, T].map(written)).toEqual([[], ['path', 'state']])
    })

    it('keeps the pointer right when the change adds another sample in place of the one shown', () => {
        const before = library({[S]: sample({path: 'k.wav'}), [U]: sample({path: 'k.wav'})})
        const {after, delta, written} = changed(before, but(before, S, {deleted: true}),
            {id: T, path: 'k.wav', content: LOW, deleted: false})
        expect(after.conflicts.get(U)?.sameAs).toBe(T)
        expect([...delta.conflicts.keys()]).toEqual([U])
        expect([S, T, U].map(written)).toEqual([['state'], EVERY, []])
    })
})

it('does not touch conflicts elsewhere in the library', () => {
    const before = library({
        [S]: editedTwice, [T]: sample({path: 'k.wav'}), [U]: sample({path: 'k.wav', content: HIGH}),
        [V]: sample({path: [[C1, 'a.wav'], [C3, 'b.wav']], state: [[C1, 'live'], [C2, 'deleted']]}),
    })
    const {delta} = changed(before, but(before, T, {path: 't.wav'}))
    expect(delta.records.map(({id}) => id)).toEqual([T])
    expect([...delta.conflicts.keys()]).toEqual([U])
    const other = changed(before, but(before, S, {content: MIDDLE})).delta
    expect(other.records.map(({id}) => id)).toEqual([S])
    expect([...other.conflicts.keys()].sort()).toEqual([S, COPY].sort())
})

describe('many samples that wanted one name', () => {
    const id = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`
    const content = (n: number) => ({hash: n.toString(16).padStart(64, '0'), size: n})
    const ids = Array.from({length: 201}, (_, n) => id(n))

    function settledQuickly(before: Shown, ...wanted: readonly SampleRecord[]): Shown {
        const rounds = jest.spyOn(showing, 'show')
        const delta = settleChange(before, wanted)
        const {length} = rounds.mock.calls
        rounds.mockRestore()
        expect(length).toBeLessThan(6)
        const after = expectOnlyAsked(before, wanted, delta)
        const slowly = settleOneByOne(before, wanted)
        expect(slowly.rounds).toBeGreaterThan(200)
        expectSame(after, slowly.after)
        expectSame(allWritten(before, after), slowly.written)
        return after
    }

    it('settles 200 samples that wanted one name when its holder is deleted', () => {
        const before = library(Object.fromEntries(ids.map((x, n) => [x, sample({path: 'k.wav', content: content(n)})])))
        expect(before.conflicts.size).toBe(200)
        const after = settledQuickly(before, but(before, ids[0], {deleted: true}))
        expect(after.conflicts.size).toBe(0)
        expect(recordOf(after, ids[200]).path).toBe('k (conflict 000000c8).wav')
    })

    it('settles 200 identical samples when the one shown for them is deleted', () => {
        const before = library(Object.fromEntries(ids.map(x => [x, sample({path: 'k.wav'})])))
        const after = settledQuickly(before, but(before, ids[0], {deleted: true}))
        expect(after.conflicts.size).toBe(0)
        expect([...after.records.values()].every(({deleted}) => deleted)).toBe(true)
    })
})

describe('settling several in one round gives what one at a time does', () => {
    const uuid = (digit: string, last = 1) => `${digit.repeat(8)}-0000-4000-8000-00000000000${last}`
    const other = (n: number) => ({hash: `${n}`.repeat(64), size: n})
    const BOTH = [[C1, 'live'], [C2, 'deleted']] as const
    const HOLDER = uuid('0')

    function expectAsSlowly(before: Shown, ...wanted: readonly SampleRecord[]) {
        const {after, written} = changed(before, ...wanted)
        const slowly = settleOneByOne(before, wanted)
        expect(after).toEqual(slowly.after)
        expect(allWritten(before, after)).toEqual(slowly.written)
        return {after, written}
    }

    it('when IDs begin alike, so that one takes the name that another leaves', () => {
        const alike = [1, 2, 3].map(n => uuid('a', n))
        const before = library({
            [HOLDER]: sample({path: 'k.wav', content: other(1)}), [uuid('1')]: sample({path: 'k.wav', content: other(2)}),
            [alike[0]]: sample({path: 'k.wav', content: other(3)}), [alike[1]]: sample({path: 'k.wav', content: other(4)}),
            [alike[2]]: sample({path: 'k.wav', content: other(4), state: BOTH}),
        })
        const {written} = expectAsSlowly(before, but(before, HOLDER, {deleted: true}))
        expect(written(alike[2])).toEqual(['path'])
    })

    it('when a name that others wait for is free before the rest are settled', () => {
        const last = uuid('7')
        const name = 'k (conflict 77777777).wav'
        const before = library({
            [HOLDER]: sample({path: 'k.wav', content: other(1)}), [uuid('1')]: sample({path: 'k.wav', content: other(2)}),
            [uuid('5')]: sample({path: 'k.wav', content: other(3)}), [uuid('6')]: sample({path: 'k.wav', content: other(4)}),
            [last]: sample({path: 'k.wav', content: other(4), state: BOTH}),
            [uuid('8')]: sample({path: name, content: other(5)}), [uuid('9')]: sample({path: name, content: other(6)}),
        })
        const {written} = expectAsSlowly(
            before, but(before, HOLDER, {deleted: true}), but(before, uuid('8'), {deleted: true}))
        expect(written(last)).toEqual(['path'])
    })

    it('when those who wait have copies that want one name too', () => {
        // The copy of the last, which keeps waiting, comes after those of the others.
        const [first, second, , last] = [1, 2, 3, 4].map(digit => Array.from({length: 9}, (_, n) => uuid(`${digit}`, n + 1))
            .find(id => Math.min(Math.floor(parseInt(copyId(id, HIGH.hash)[0], 16) / 4), 3) === digit - 1) ?? '')
        const twice = (n: number) => sample({path: 'k.wav', content: [[C1, other(n)], [C2, HIGH]]})
        const before = library({
            [HOLDER]: sample({path: 'k.wav', content: other(5)}), [first]: twice(1), [second]: twice(2), [last]: twice(4),
        })
        const {after} = expectAsSlowly(before, but(before, HOLDER, {deleted: true}),
            {id: uuid('3'), path: 'k.wav', content: other(6), deleted: false})
        expect([...after.conflicts.keys()].sort()).toEqual([last, copyId(last, HIGH.hash)].sort())
    })

    it('when one who waits counts as the copy of another who waits', () => {
        const [moves, next, stays] = [6, 7, 8].map(digit => uuid(`${digit}`))
        // Before its original in the line. Once it is deleted, a new copy would for a moment take the name of `copy`.
        const [original = '', first = ''] = Array.from({length: 9}, (_, n) => uuid('6', n + 1))
            .map(id => [id, copyId(id, HIGH.hash)]).find(([id, real]) =>
                real < id && copyId(real, HIGH.hash) < copyId(stays, HIGH.hash)) ?? []
        expect(original.slice(0, 8)).toBe(moves.slice(0, 8))
        const twice = (n: number) => sample({path: 'k.wav', content: [[C1, other(n)], [C2, HIGH]]})
        const before = library({
            [HOLDER]: sample({path: 'k.wav', content: HIGH}), [first]: sample({path: 'k.wav', content: HIGH}),
            [original]: twice(1), [stays]: twice(2),
        })
        const copy = copyId(stays, HIGH.hash)
        expect(before.conflicts.get(first)?.sameAs).toBe(HOLDER)
        expect(before.conflicts.get(copy)?.copyOf).toBe(stays)
        const {written} = expectAsSlowly(before, but(before, HOLDER, {deleted: true}),
            {id: next, path: 'k.wav', content: other(6), deleted: false})
        expect([original, copy].map(written)).toEqual([EVERY, EVERY])
    })
})

describe('changes without conflicts, and changes that cannot be', () => {
    const before = library({[S]: sample({path: 'k.wav'}), [T]: sample({path: 't.wav'})})
    const conflicted = library({[S]: editedTwice, [T]: sample({path: 't.wav'})})

    it('returns the wanted records unchanged, and no entries, when there are no conflicts', () => {
        const rounds = jest.spyOn(showing, 'show')
        const wanted = [but(before, T, {deleted: true}), {id: U, path: 'new.wav', content: HIGH, deleted: false}]
        const delta = settleChange(before, wanted)
        expect(rounds).not.toHaveBeenCalled()
        rounds.mockRestore()
        expect(delta).toEqual({records: wanted, conflicts: new Map()})
        expectOnlyAsked(before, wanted, delta)
    })

    it('leaves out records that are wanted as they are, and settles nothing for them', () => {
        for (const shown of [before, conflicted]) {
            expect(changed(shown, ...shown.records.values()).delta).toEqual({records: [], conflicts: new Map()})
        }
    })

    it.each([['without', before], ['with', conflicted]])('refuses two records of one sample, %s conflicts', (_, shown) =>
        expect(() => settleChange(shown, [but(shown, T, {path: 'a.wav'}), but(shown, T, {path: 'b.wav'})]))
            .toThrow(expect.objectContaining({code: 'BAD_RECORD', details: [T]})))

    it('refuses a change after which two samples would have one path', () =>
        expect(() => settleChange(conflicted, [but(conflicted, T, {path: 'Drums/K.wav'})]))
            .toThrow(expect.objectContaining({code: 'BAD_RECORD', details: [T]})))
})

describe('settling as shown', () => {
    const before = library({
        [S]: sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]}),
        [T]: sample({path: [[C1, 'k.wav'], [C2, 'z.wav']], content: MIDDLE}),
        [U]: sample({path: 'k.wav'}),
        [V]: sample({path: 'v.wav', state: [[C1, 'live'], [C2, 'deleted']]}),
    })

    function settled(shown: Shown, ...ids: readonly SampleId[]) {
        const delta = settleAsShown(shown, new Set(ids))
        expect(delta.records).toEqual([])
        const after = expectOnlyAsked(shown, [], delta)
        return {after, written: (id: SampleId) => [...writtenFields(shown, after, id)].sort()}
    }

    it('settleAsShown changes no shown record and leaves none of these conflicts', () => {
        expect([...before.conflicts.keys()].sort()).toEqual([S, T, U, V, COPY].sort())
        // Named by the holder, by those that it holds the name against, or by its copy.
        for (const id of [S, T, U, COPY]) {
            const {after, written} = settled(before, id)
            expect([...after.conflicts.keys()]).toEqual([V])
            expect([S, T, U, V, COPY].map(written)).toEqual([['content', 'state'], ['path'], ['state'], [], EVERY])
        }
        const {after, written} = settled(before, V)
        expect([...after.conflicts.keys()].sort()).toEqual([S, T, U, COPY].sort())
        expect(written(V)).toEqual(['state'])
        expect(settled(before, ...before.records.keys()).after.conflicts.size).toBe(0)
    })

    it('settles writes that agree, and those of a deleted sample', () => {
        const shown = library({
            [S]: sample({path: 'k.wav', content: [[C1, LOW], [C2, LOW]]}),
            [T]: sample({path: [[C1, 'a.wav'], [C2, 'b.wav']], content: [[C1, LOW], [C2, HIGH]], state: 'deleted'}),
        })
        const {after, written} = settled(shown, S, T)
        expect(after.conflicts.size).toBe(0)
        expect([S, T].map(written)).toEqual([['content', 'state'], ['content', 'path']])
    })

    it('settles the name of a file when a sample in the folder of that name is given', () => {
        const shown = library({[S]: sample({path: 'Drums'}), [T]: sample({path: 'drums/x/a.wav'})})
        expect(settled(shown, T).after.conflicts.size).toBe(0)
        expect(settled(shown, S).after.conflicts.size).toBe(0)
    })

    it('settles copies that share a name with a copy of the sample', () => {
        const shown = library({[S]: editedTwice, [T]: {...editedTwice, path: sample({path: 'DRUMS/K.wav'}).path}})
        const name = conflictName('Drums/k.wav', HIGH.hash.slice(0, 8))
        expect([...shown.records.values()].filter(({path}) => path.toLowerCase().includes('conflict'))).toHaveLength(2)
        const {after} = settled(shown, S)
        expect(after.conflicts.size).toBe(0)
        expect([...after.records.values()].some(({path}) => path.toLowerCase() === name.toLowerCase())).toBe(true)
    })

    it('does nothing without conflicts, and refuses a sample that is not in the library', () => {
        const none = library({[S]: sample({path: 'k.wav'})})
        expect(settleAsShown(none, new Set([S]))).toEqual({records: [], conflicts: new Map()})
        for (const shown of [none, before]) {
            const unknown = 'ffffffff-0000-4000-8000-000000000009'
            expect(() => settleAsShown(shown, new Set([unknown])))
                .toThrow(expect.objectContaining({code: 'BAD_RECORD', details: [unknown]}))
        }
    })
})

describe('writtenFields', () => {
    const before = library({[S]: editedTwice})

    it('names nothing for copies that exist only while the conflict does, or when nothing changes', () => {
        expect(writtenFields(before, before, S).size).toBe(0)
        expect(writtenFields(library({[S]: sample({path: 'Drums/k.wav'})}), before, COPY).size).toBe(0)
    })

    it('names every field of a new sample', () =>
        expect([...writtenFields(library({}), library({[S]: sample({path: 'k.wav'})}), S)].sort()).toEqual(EVERY))

    it('refuses a sample that the library does not have afterwards', () =>
        expect(() => writtenFields(before, library({}), S))
            .toThrow(expect.objectContaining({code: 'BAD_RECORD', details: [S]})))
})
