import {planAdd, planDelete, planMove, planRecord} from "@/manager/planner"
import {edit, HEAD, inputOf, sample, thrown, uuid} from "./plan-fixtures"

const move = (from: string, to: string) => ({kind: 'move', from, to}) as const
const remove = (path: string) => ({kind: 'delete', path}) as const
const add = (into: string) => ({kind: 'add', sources: ['/in'], into}) as const
const record = (...paths: string[]) => paths.length ? {kind: 'record', paths} as const : {kind: 'record'} as const
const sourceOf = (path: string) => `/lib/${path}`
const settled: ReadonlySet<string> = new Set<string>()

describe('planMove', () => {
    test('moves every sample under a folder in one plan', () => {
        const a = sample(1, 'Drums/kick.wav')
        const b = sample(2, 'Drums/Snares/s.wav')
        const other = sample(3, 'Drumsticks/x.wav')
        const gone = sample(4, 'Drums/old.wav', 4, true)
        const op = move('drums', 'Kits/Drums')
        const plan = planMove(op, inputOf([a, b, other, gone]))
        expect(plan.deltas).toEqual([
            {before: a, after: {...a, path: 'Kits/Drums/kick.wav'}},
            {before: b, after: {...b, path: 'Kits/Drums/Snares/s.wav'}},
        ])
        expect(plan.operation).toBe(op)
        expect(plan.expectedHead).toBe(HEAD)
        expect(plan.meta).toEqual(
            {version: 1, kind: 'move', machine: 'studio', summary: 'Move drums to Kits/Drums (2 samples)'})
        expect([plan.ingests, plan.skipped, plan.needsConfirmation]).toEqual([[], [], false])
    })

    test('refuses to move onto a taken path, differing only by case', () => {
        const input = inputOf([sample(1, 'a/one.wav'), sample(2, 'b/two.wav')])
        expect(thrown(() => planMove(move('a/one.wav', 'B/TWO.wav'), input)))
            .toMatchObject({code: 'PATH_TAKEN', details: ['B/TWO.wav']})
    })

    test('refuses a file where a folder is, and a folder where a file is', () => {
        const input = inputOf([sample(1, 'x.wav'), sample(2, 'Kits/a.wav'), sample(3, 'loose.wav')])
        expect(thrown(() => planMove(move('x.wav', 'kits'), input)).code).toBe('PATH_TAKEN')
        expect(thrown(() => planMove(move('x.wav', 'loose.wav/x.wav'), input)).code).toBe('PATH_TAKEN')
    })

    test('allows a case-only rename of a file and of a folder', () => {
        const input = inputOf([sample(1, 'Kits/kick.wav'), sample(2, 'Kits/snare.wav')])
        expect(planMove(move('Kits/kick.wav', 'Kits/Kick.wav'), input).deltas.map(d => d.after.path))
            .toEqual(['Kits/Kick.wav'])
        expect(planMove(move('kits', 'KITS'), input).deltas.map(d => d.after.path))
            .toEqual(['KITS/kick.wav', 'KITS/snare.wav'])
    })

    test('refuses to move a folder into itself', () => {
        const input = inputOf([sample(1, 'Kits/kick.wav')])
        expect(thrown(() => planMove(move('Kits', 'kits/Old'), input)).code).toBe('BAD_PATH')
    })

    test('leaves a destination that is deleted free, and ignores unrecorded edits', () => {
        const input = inputOf([sample(1, 'a.wav'), sample(2, 'b.wav', 2, true)], {edited: [edit(1, 'a.wav')]})
        expect(planMove(move('a.wav', 'b.wav'), input).deltas).toHaveLength(1)
    })

    test('says when nothing matches or nothing would change', () => {
        const input = inputOf([sample(1, 'a.wav'), sample(2, 'b.wav', 2, true)])
        expect(thrown(() => planMove(move('b.wav', 'c.wav'), input)).code).toBe('NOT_FOUND')
        expect(thrown(() => planMove(move('a.wav', 'a.wav'), input)).code).toBe('NOTHING_TO_DO')
    })
})

describe('planDelete', () => {
    test('marks every live sample under the path', () => {
        const a = sample(1, 'Drums/kick.wav')
        const plan = planDelete(remove('DRUMS'), inputOf([a, sample(2, 'other.wav')]))
        expect(plan.deltas).toEqual([{before: a, after: {...a, deleted: true}}])
        expect(plan.meta.summary).toBe('Delete DRUMS (1 sample)')
    })

    test('refuses to delete a sample with unrecorded edits', () => {
        const input = inputOf([sample(1, 'Drums/kick.wav'), sample(2, 'Drums/snare.wav')],
            {edited: [edit(1, 'Old/kick.wav'), edit(2, 'Drums/snare.wav')]})
        expect(thrown(() => planDelete(remove('Drums'), input)))
            .toMatchObject({code: 'UNRECORDED_EDITS', details: ['Old/kick.wav', 'Drums/snare.wav']})
    })

    test('asks for confirmation above 100 samples', () => {
        const many = (count: number) => inputOf(Array.from({length: count}, (_, i) => sample(i, `d/${i}.wav`)))
        expect(planDelete(remove('d'), many(100)).needsConfirmation).toBe(false)
        expect(planDelete(remove('d'), many(101)).needsConfirmation).toBe(true)
    })

    test('throws when nothing matches', () => {
        expect(thrown(() => planDelete(remove('d'), inputOf([sample(1, 'a.wav')]))).code).toBe('NOT_FOUND')
    })
})

describe('planAdd', () => {
    const files = [{source: '/in/a.wav', relative: 'a.wav'}, {source: '/in/sub/b.wav', relative: 'sub/b.wav'}]

    test('places each file under the destination', () => {
        const plan = planAdd(add('Kits'), inputOf([]), '/lib', files)
        expect(plan.ingests).toEqual([
            {source: '/in/a.wav', record: {id: uuid(1000), path: 'Kits/a.wav', deleted: false}},
            {source: '/in/sub/b.wav', record: {id: uuid(1001), path: 'Kits/sub/b.wav', deleted: false}},
        ])
        expect(plan.meta).toMatchObject({kind: 'add', summary: 'Add 2 samples into Kits'})
        expect(plan.deltas).toEqual([])
    })

    test('an empty destination is the top level', () => {
        const plan = planAdd(add(''), inputOf([]), '/lib', files)
        expect(plan.ingests.map(i => i.record.path)).toEqual(['a.wav', 'sub/b.wav'])
    })

    test('lists every taken path, among the files too', () => {
        const input = inputOf([sample(1, 'A.WAV')])
        const twice = [...files, {source: '/in/c', relative: 'c.wav'}, {source: '/in/C', relative: 'C.wav'}]
        expect(thrown(() => planAdd(add(''), input, '/lib', twice)))
            .toMatchObject({code: 'PATH_TAKEN', details: ['a.wav', 'c.wav', 'C.wav']})
    })

    test('refuses to add a file already inside the library folder, suggesting record', () => {
        const inside = thrown(() => planAdd(add(''), inputOf([]), '/lib',
            [{source: '/lib/x/a.wav', relative: 'a.wav'}]))
        expect(inside).toMatchObject({code: 'BAD_PATH', details: ['/lib/x/a.wav']})
        expect(inside.message).toContain('record')
        const beside = [{source: '/library/a.wav', relative: 'a.wav'}, {source: '/lib/../..a', relative: 'b.wav'}]
        expect(planAdd(add(''), inputOf([]), '/lib', beside).ingests).toHaveLength(2)
    })

    test('has nothing to do without files', () => {
        expect(thrown(() => planAdd(add(''), inputOf([]), '/lib', [])).code).toBe('NOTHING_TO_DO')
    })
})

describe('planRecord', () => {
    test('records an edit made from the current version as an edit', () => {
        const input = inputOf([sample(1, 'Drums/k.wav')], {edited: [edit(1, 'Drums/k.wav')]})
        const plan = planRecord(record(), input, sourceOf, settled)
        expect(plan.ingests).toEqual([
            {source: '/lib/Drums/k.wav', record: {id: uuid(1), path: 'Drums/k.wav', deleted: false}}])
        expect(plan.meta).toMatchObject({kind: 'edit', summary: 'Record 1 sample'})
    })

    test('an edit of a sample since moved goes to its path now', () => {
        const input = inputOf([sample(1, 'New/k.wav')], {edited: [edit(1, 'Old/k.wav')]})
        expect(planRecord(record(), input, sourceOf, settled).ingests).toEqual([
            {source: '/lib/Old/k.wav', record: {id: uuid(1), path: 'New/k.wav', deleted: false}}])
    })

    test('records an edit made from an old version as a new sample beside it', () => {
        const input = inputOf([sample(1, 'Drums/k.wav', 2)], {edited: [edit(1, 'Drums/k.wav', 1)]})
        const plan = planRecord(record(), input, sourceOf, settled)
        expect(plan.ingests).toEqual([{
            source: '/lib/Drums/k.wav',
            record: {id: uuid(1000), path: 'Drums/k (edited copy).wav', deleted: false},
        }])
        expect(plan.meta.kind).toBe('edit')
    })

    test('numbers copy names past those taken, by records and by files not recorded', () => {
        const input = inputOf(
            [sample(1, 'k.wav', 9), sample(2, 'K (Edited Copy).wav'), sample(3, '.hidden', 9), sample(4, 'd.x/n', 9)],
            {
                edited: [edit(1, 'k.wav'), edit(3, '.hidden'), edit(4, 'd.x/n')],
                unknown: ['k (edited copy 2).wav'],
            })
        const plan = planRecord(record('k.wav', '.hidden', 'd.x'), input, sourceOf, settled)
        expect(plan.ingests.map(i => i.record.path))
            .toEqual(['k (edited copy 3).wav', '.hidden (edited copy)', 'd.x/n (edited copy)'])
    })

    test('two edits of one sample never share a name or an id', () => {
        const input = inputOf([sample(1, 'k.wav', 9)], {edited: [edit(1, 'k.wav'), edit(1, 'K (edited copy).wav')]})
        const paths = planRecord(record(), input, sourceOf, settled).ingests.map(i => i.record.path)
        // The second file already is where its copy belongs.
        expect(paths).toEqual(['k (edited copy 2).wav', 'k (edited copy).wav'])
        const current = inputOf([sample(1, 'b.wav')], {edited: [edit(1, 'a.wav'), edit(1, 'b.wav')]})
        expect(planRecord(record(), current, sourceOf, settled).ingests.map(i => [i.source, i.record])).toEqual([
            ['/lib/b.wav', {id: uuid(1), path: 'b.wav', deleted: false}],
            ['/lib/a.wav', {id: uuid(1000), path: 'b (edited copy).wav', deleted: false}],
        ])
    })

    test('an edit of a deleted or unknown sample is a new one, at its own path if free', () => {
        const input = inputOf([sample(1, 'a.wav', 1, true), sample(2, 'b.wav', 2, true), sample(3, 'B.wav')],
            {edited: [edit(1, 'a.wav'), edit(2, 'b.wav'), edit(7, 'c.wav')]})
        expect(planRecord(record(), input, sourceOf, settled).ingests.map(i => i.record)).toEqual([
            {id: uuid(1000), path: 'a.wav', deleted: false},
            {id: uuid(1001), path: 'b (edited copy).wav', deleted: false},
            {id: uuid(1002), path: 'c.wav', deleted: false},
        ])
    })

    test('records unknown files, never missing or unsupported ones', () => {
        const input = inputOf([sample(1, 'gone.wav')],
            {unknown: ['new/a.wav'], missing: ['gone.wav'], unsupported: ['link']})
        const plan = planRecord(record(), input, sourceOf, settled)
        expect(plan.ingests).toEqual([
            {source: '/lib/new/a.wav', record: {id: uuid(1000), path: 'new/a.wav', deleted: false}}])
        expect([plan.meta.kind, plan.deltas, plan.skipped]).toEqual(['add', [], []])
    })

    test('skips a used path when recording everything, and refuses it when named', () => {
        const input = inputOf([sample(1, 'a.wav'), sample(2, 'b/c.wav')],
            {unknown: ['A.wav', 'B', 'new.wav', 'New.wav']})
        const plan = planRecord(record(), input, sourceOf, settled)
        expect(plan.ingests.map(i => i.record.path)).toEqual(['new.wav'])
        expect(plan.skipped).toEqual(
            ['A.wav', 'B', 'New.wav'].map(path => ({path, reason: 'path-taken'})))
        expect(thrown(() => planRecord(record('a.wav', 'B'), input, sourceOf, settled)))
            .toMatchObject({code: 'PATH_TAKEN', details: ['A.wav', 'B']})
    })

    test('leaves files that are still changing, as still-changing skips', () => {
        const input = inputOf([sample(1, 'k.wav')], {edited: [edit(1, 'k.wav')], unknown: ['n.wav']})
        const plan = planRecord(record(), input, sourceOf, new Set(['k.wav', 'n.wav']))
        expect(plan.ingests).toEqual([])
        expect(plan.skipped).toEqual(
            [{path: 'k.wav', reason: 'still-changing'}, {path: 'n.wav', reason: 'still-changing'}])
    })

    test('takes files and folders by name', () => {
        const input = inputOf([sample(1, 'same/s.wav')], {unknown: ['a/1.wav', 'b/2.wav', 'c.wav']})
        expect(planRecord(record('A', 'c.wav'), input, sourceOf, settled).ingests.map(i => i.record.path))
            .toEqual(['a/1.wav', 'c.wav'])
        expect(thrown(() => planRecord(record('a', 'nowhere'), input, sourceOf, settled)))
            .toMatchObject({code: 'NOT_FOUND', details: ['nowhere']})
        expect(thrown(() => planRecord(record('same'), input, sourceOf, settled)).code).toBe('NOTHING_TO_DO')
        expect(thrown(() => planRecord(record(), inputOf([]), sourceOf, settled)).code).toBe('NOTHING_TO_DO')
    })

    test('refuses an unsupported file only when it is named exactly', () => {
        const input = inputOf([], {unknown: ['d/a.wav'], unsupported: ['d/link']})
        expect(thrown(() => planRecord(record('d/link'), input, sourceOf, settled)))
            .toMatchObject({code: 'UNSUPPORTED_FILE', details: ['d/link']})
        expect(planRecord(record('d'), input, sourceOf, settled).ingests).toHaveLength(1)
    })

    test('asks for confirmation above 100 files', () => {
        const input = inputOf([], {unknown: Array.from({length: 101}, (_, i) => `${i}.wav`)})
        expect(planRecord(record(), input, sourceOf, settled).needsConfirmation).toBe(true)
    })
})
