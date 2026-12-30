import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {settleAsShown, settleChange} from "@/manager/merge/settle"
import * as showing from "@/manager/merge/show"
import {SampleWrites, ShownSamples} from "@/manager/merge/types"
import {readWrites, writtenFields} from "@/manager/merge/writes"
import {rebase} from "@/manager/paths"
import {SampleId, SampleRecord} from "@/manager/types"
import {allWritten, changed, expectOnlyAsked, expectSame, settleByModel} from "./settle-fixtures"
import {C1, C2, C3, HIGH, LOW, MIDDLE, sample} from "./show-fixtures"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'
const V = 'dddddddd-0000-4000-8000-000000000004'
const EVERY = ['content', 'path', 'state']
const COPY = copyId(S, HIGH.hash)

function library(samples: Record<SampleId, SampleWrites>): ShownSamples {
    return showing.show(new Map(Object.entries(samples)))
}

function recordOf({records}: ShownSamples, id: SampleId): SampleRecord {
    const record = records.get(id)
    if (record === undefined) {
        throw new Error(`No record ${id}`)
    }
    return record
}

/** The record with something altered. */
function but(shown: ShownSamples, id: SampleId, altered: Partial<SampleRecord>): SampleRecord {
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

    function settled(before: ShownSamples, ...wanted: readonly SampleRecord[]): ShownSamples {
        const {after} = changed(before, ...wanted)
        const model = settleByModel(before, wanted)
        expectSame(after, model.after)
        expectSame(allWritten(before, after), model.written)
        return after
    }

    it('settles 200 samples that wanted one name when its holder is deleted', () => {
        const before = library(Object.fromEntries(ids.map((x, n) => [x, sample({path: 'k.wav', content: content(n)})])))
        expect(before.conflicts.size).toBe(200)
        const after = settled(before, but(before, ids[0], {deleted: true}))
        expect(after.conflicts.size).toBe(0)
        expect(recordOf(after, ids[200]).path).toBe('k (conflict 000000c8).wav')
    })

    it('settles 200 identical samples when the one shown for them is deleted', () => {
        const before = library(Object.fromEntries(ids.map(x => [x, sample({path: 'k.wav'})])))
        const after = settled(before, but(before, ids[0], {deleted: true}))
        expect(after.conflicts.size).toBe(0)
        expect([...after.records.values()].every(({deleted}) => deleted)).toBe(true)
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

    function settled(shown: ShownSamples, ...ids: readonly SampleId[]) {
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

    it('settles samples that share a name with a copy of the sample, but not with the sample', () => {
        const name = conflictName('k.wav', HIGH.hash.slice(0, 8))
        const shown = library({
            [S]: sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]}),
            [T]: sample({path: name}), [U]: sample({path: name, content: MIDDLE}),
        })
        expect([...shown.conflicts.keys()].sort()).toEqual([S, U, COPY].sort())
        const {after, written} = settled(shown, S)
        expect(after.conflicts.size).toBe(0)
        expect([S, T, U, COPY].map(written)).toEqual([['content', 'state'], [], ['path'], EVERY])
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
