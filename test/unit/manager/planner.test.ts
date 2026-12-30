import {planAdd, planDelete, planMove} from "@/manager/planner"
import {edit, HEAD, inputOf, sample, thrown, uuid} from "./plan-fixtures"

const move = (from: string, to: string) => ({kind: 'move', from, to}) as const
const remove = (path: string) => ({kind: 'delete', path}) as const
const add = (into: string) => ({kind: 'add', sources: ['/in'], into}) as const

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
        expect(plan.meta).toEqual({
            version: 1, kind: 'move', machine: 'studio', summary: 'Move drums to Kits/Drums (2 samples)',
            moved: {from: 'drums', to: 'Kits/Drums'},
        })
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

    test('refuses a new path that clashes with an unrecorded file, listing all of them', () => {
        const input = inputOf([sample(1, 'in/a.wav'), sample(2, 'in/b.wav'), sample(3, 'in/c/d.wav'), sample(4, 'z')], {
            unknown: ['OUT/A.wav'], unsupported: ['out/b.wav/link'], edited: [edit(4, 'out/c')],
        })
        expect(thrown(() => planMove(move('in', 'out'), input)))
            .toMatchObject({code: 'PATH_TAKEN', details: ['out/a.wav', 'out/b.wav', 'out/c/d.wav']})
    })

    test('a moved sample is never blocked by its own edits, nor by those of others that move', () => {
        const input = inputOf([sample(1, 'Kits/a.wav'), sample(2, 'Kits/b.wav')],
            {edited: [edit(1, 'Kits/a.wav'), edit(2, 'kits/A.wav')]})
        expect(planMove(move('Kits', 'KITS'), input).deltas).toHaveLength(2)
        expect(planMove(move('Kits/a.wav', 'Kits/A.wav'), inputOf([sample(1, 'Kits/a.wav')],
            {edited: [edit(1, 'Kits/a.wav')]})).deltas).toHaveLength(1)
    })

    test('changes the spelling of a folder named as it is typed', () => {
        const plan = planMove(move('drums', 'drums'), inputOf([sample(1, 'Drums/a.wav')]))
        expect(plan.deltas.map(d => d.after.path)).toEqual(['drums/a.wav'])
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

    test('refuses a path where an unrecorded file is', () => {
        const input = inputOf([sample(1, 'z')], {unknown: ['A.wav'], edited: [edit(1, 'sub')]})
        expect(thrown(() => planAdd(add(''), input, '/lib', files)))
            .toMatchObject({code: 'PATH_TAKEN', details: ['a.wav', 'sub/b.wav']})
    })

    test('has nothing to do without files', () => {
        expect(thrown(() => planAdd(add(''), inputOf([]), '/lib', [])).code).toBe('NOTHING_TO_DO')
    })
})
