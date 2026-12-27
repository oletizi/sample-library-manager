import {Change, SampleRecord} from "@/manager/types"
import {planRedo, planUndo} from "@/manager/undo-planner"
import {applied, CHANGE, delta, edit, inputOf, sample, thrown} from "./plan-fixtures"

const undo = (path?: string) => path === undefined
    ? {kind: 'undo', change: CHANGE} as const : {kind: 'undo', change: CHANGE, path} as const
const redo = {kind: 'redo', change: CHANGE} as const
const at = (r: SampleRecord, path: string): SampleRecord => ({...r, path})
const newContent = (r: SampleRecord): SampleRecord => ({...r, content: {hash: 'f'.repeat(64), size: 5}})
const deleted = (r: SampleRecord): SampleRecord => ({...r, deleted: true})
const a = sample(1, 'a.wav')
const b = sample(2, 'b.wav')

describe('planUndo', () => {
    test('undoing a move keeps a later edit', () => {
        const moved = at(a, 'x/a.wav')
        const edited = newContent(moved)
        const plan = planUndo(undo(), inputOf([edited]), [delta(a, moved)])
        expect(plan.deltas).toEqual([{before: edited, after: at(edited, 'a.wav')}])
        expect(plan.skipped).toEqual([])
        expect(plan.meta).toEqual({
            version: 1, kind: 'undo', machine: 'studio', target: CHANGE, summary: 'Undo bbbbbbb (1 sample)'})
    })

    test('undoing an edit keeps a later move', () => {
        const edited = newContent(a)
        const moved = at(edited, 'x/a.wav')
        expect(planUndo(undo(), inputOf([moved]), [delta(a, edited)]).deltas)
            .toEqual([{before: moved, after: at(a, 'x/a.wav')}])
    })

    test('skips a field that changed again, as changed-since', () => {
        const both = newContent(at(a, 'x.wav'))
        const later = at(both, 'y.wav')
        const plan = planUndo(undo(), inputOf([later]), [delta(a, both)])
        expect(plan.deltas).toEqual([{before: later, after: at(a, 'y.wav')}])
        expect(plan.skipped).toEqual([{path: 'y.wav', reason: 'changed-since'}])
    })

    test('undoing an add deletes the sample only if it is unchanged since', () => {
        const plan = planUndo(undo(), inputOf([a, at(b, 'moved.wav')]), [delta(null, a), delta(null, b)])
        expect(plan.deltas).toEqual([{before: a, after: deleted(a)}])
        expect(plan.skipped).toEqual([{path: 'moved.wav', reason: 'changed-since'}])
    })

    test('undoing a delete skips a path now used by another sample', () => {
        const input = inputOf([deleted(a), deleted(b), sample(3, 'A.wav')])
        const plan = planUndo(undo(), input, [delta(a, deleted(a)), delta(b, deleted(b))])
        expect(plan.deltas).toEqual([{before: deleted(b), after: b}])
        expect(plan.skipped).toEqual([{path: 'a.wav', reason: 'path-taken'}])
    })

    test('undoes a swap, and a case-only rename', () => {
        const swapped = [at(a, 'b.wav'), at(b, 'a.wav')]
        const plan = planUndo(undo(), inputOf(swapped), [delta(a, swapped[0]), delta(b, swapped[1])])
        expect(plan.deltas.map(d => d.after)).toEqual([a, b])
        const upper = at(a, 'A.wav')
        expect(planUndo(undo(), inputOf([upper]), [delta(a, upper)]).deltas.map(d => d.after)).toEqual([a])
    })

    test('a sample that cannot go back keeps the next one out of its place, and so on', () => {
        const n = 5000
        const befores = Array.from({length: n}, (_, i) => sample(i, `${i}.wav`))
        const afters = befores.map((r, i) => at(r, `${i + 1}.wav`))
        const input = inputOf([...afters, sample(n + 1, '0.wav'), sample(n + 2, 'free.wav', 1, true)])
        const deltas = [...befores.map((r, i) => delta(r, afters[i])),
            delta(sample(n + 2, 'free.wav'), sample(n + 2, 'free.wav', 1, true))]
        const plan = planUndo(undo(), input, deltas)
        expect(plan.skipped).toHaveLength(n)
        expect(plan.deltas.map(d => d.after.path)).toEqual(['free.wav'])
    })

    test('skips both of two samples that clash only with each other', () => {
        const input = inputOf([at(a, 'x.wav'), at(b, 'y.wav'), sample(3, 'c.wav', 3, true)])
        const plan = planUndo(undo(), input, [
            delta(at(a, 'same.wav'), at(a, 'x.wav')), delta(at(b, 'SAME.wav'), at(b, 'y.wav')),
            delta(sample(3, 'c.wav'), sample(3, 'c.wav', 3, true)),
        ])
        expect(plan.deltas.map(d => d.after.path)).toEqual(['c.wav'])
        expect(plan.skipped).toEqual(
            [{path: 'x.wav', reason: 'path-taken'}, {path: 'y.wav', reason: 'path-taken'}])
    })

    test('skips only the sample that clashes with an untouched one, in a folder clash', () => {
        const file = at(a, 'p.wav')
        const inside = at(b, 'q.wav')
        const input = inputOf([file, inside, sample(3, 'd/other.wav')])
        const plan = planUndo(undo(), input, [delta(at(a, 'd'), file), delta(at(b, 'd/b.wav'), inside)])
        expect(plan.deltas.map(d => d.after.path)).toEqual(['d/b.wav'])
        expect(plan.skipped).toEqual([{path: 'p.wav', reason: 'path-taken'}])
    })

    test('an unmoved sample stays when another would come back onto it', () => {
        const edited = newContent(a)
        const input = inputOf([edited, at(b, 'x.wav')])
        const plan = planUndo(undo(), input, [delta(a, edited), delta(at(b, 'a.wav'), at(b, 'x.wav'))])
        expect(plan.deltas).toEqual([{before: edited, after: a}])
        expect(plan.skipped).toEqual([{path: 'x.wav', reason: 'path-taken'}])
    })

    test('undo with a path matches where samples were before or after the change', () => {
        const one = sample(1, 'in/1.wav')
        const two = sample(2, 'out/2.wav')
        const three = sample(3, 'out/3.wav')
        const moves = [delta(one, at(one, 'out/1.wav')), delta(two, at(two, 'in/2.wav')),
            delta(three, at(three, 'away/3.wav'))]
        const input = inputOf(moves.map(d => d.after))
        const plan = planUndo(undo('IN'), input, moves)
        expect(plan.deltas.map(d => d.after.path)).toEqual(['in/1.wav', 'out/2.wav'])
        expect(plan.meta).toMatchObject({path: 'IN', summary: 'Undo bbbbbbb under IN (2 samples)'})
        expect(thrown(() => planUndo(undo('nowhere'), input, moves)).code).toBe('NOT_FOUND')
    })

    test.each([
        ['unknown', {unknown: ['A.wav']}],
        ['unsupported', {unsupported: ['a.wav/link']}],
        ['edited, of another sample', {edited: [edit(9, 'a.wav')]}],
    ])('skips a path where an %s file is', (_, scan) => {
        const input = inputOf([at(a, 'x.wav'), at(b, 'y.wav')], scan)
        const plan = planUndo(undo(), input, [delta(a, at(a, 'x.wav')), delta(b, at(b, 'y.wav'))])
        expect(plan.deltas.map(d => d.after.path)).toEqual(['b.wav'])
        expect(plan.skipped).toEqual([{path: 'x.wav', reason: 'path-taken'}])
    })

    test('a moving sample is not blocked by its own edit', () => {
        const input = inputOf([at(a, 'x.wav')], {edited: [edit(1, 'a.wav')]})
        expect(planUndo(undo(), input, [delta(a, at(a, 'x.wav'))]).deltas).toHaveLength(1)
    })

    test('once a sample stays, its edits block others, which then block further ones', () => {
        const c = sample(3, 'c.wav')
        const input = inputOf([at(a, 'x.wav'), at(b, 'y.wav'), at(c, 'z.wav')],
            {edited: [edit(1, 'b.wav')], unknown: ['a.wav']})
        const plan = planUndo(undo(), input,
            [delta(c, at(c, 'z.wav')), delta(b, at(b, 'y.wav')), delta(a, at(a, 'x.wav'))])
        expect(plan.deltas.map(d => d.after.path)).toEqual(['c.wav'])
        expect(plan.skipped.map(s => s.path)).toEqual(['y.wav', 'x.wav'])
    })

    test('refuses to delete samples with unrecorded edits, listing them all', () => {
        const input = inputOf([a, b], {edited: [edit(1, 'a.wav'), edit(2, 'stray.wav')]})
        expect(thrown(() => planUndo(undo(), input, [delta(null, a), delta(null, b)])))
            .toMatchObject({code: 'UNRECORDED_EDITS', details: ['a.wav', 'stray.wav']})
        expect(thrown(() => planRedo(redo, input, {change: {version: 1, kind: 'undo', machine: 'm', summary: 'u',
            id: 'c'.repeat(40), at: new Date(0), machineName: 'studio', parents: []}, deltas: [delta(deleted(a), a)]})).code).toBe('UNRECORDED_EDITS')
    })

    test('changes the content and path of a sample with unrecorded edits', () => {
        const changed = newContent(at(a, 'x.wav'))
        const input = inputOf([changed], {edited: [edit(1, 'x.wav')]})
        expect(planUndo(undo(), input, [delta(a, changed)]).deltas.map(d => d.after)).toEqual([a])
    })

    test('has nothing to do when the change no longer differs', () => {
        expect(thrown(() => planUndo(undo(), inputOf([a]), [])).code).toBe('NOTHING_TO_DO')
    })

    test('refuses deltas of a sample the records do not have', () => {
        expect(thrown(() => planUndo(undo(), inputOf([]), [delta(null, a)])).code).toBe('BAD_RECORD')
    })

    test('asks for confirmation above 100 samples', () => {
        const many = Array.from({length: 101}, (_, i) => sample(i, `${i}.wav`))
        expect(planUndo(undo(), inputOf(many), many.map(r => delta(null, r))).needsConfirmation).toBe(true)
    })
})

describe('planRedo', () => {
    const change: Change = {version: 1, kind: 'undo', machine: 'studio', summary: 'u', id: 'c'.repeat(40),
        at: new Date(0), machineName: 'studio', parents: [], target: CHANGE}

    test('redo restores exactly what the undo reversed', () => {
        const start = [at(a, 'x.wav'), newContent(b), sample(3, 'c.wav')]
        const changed = [delta(a, start[0]), delta(b, start[1]), delta(null, start[2])]
        const input = inputOf(start)
        const undone = planUndo(undo(), input, changed)
        const after = applied(input.records, undone)
        const redone = planRedo(redo, inputOf(after), {change, deltas: undone.deltas})
        expect(applied(inputOf(after).records, redone)).toEqual(start)
        expect(redone.meta).toEqual({version: 1, kind: 'redo', machine: 'studio', target: change.id,
            summary: 'Redo ccccccc (3 samples)'})
        expect(redone.operation).toBe(redo)
    })

    test('keeps a later change, as changed-since', () => {
        const plan = () => planRedo(redo, inputOf([at(a, 'later.wav')]),
            {change, deltas: [delta(at(a, 'x.wav'), a)]})
        expect(plan().deltas).toEqual([])
        expect(plan().skipped).toEqual([{path: 'later.wav', reason: 'changed-since'}])
    })
})
