import {describeConflicts, isConflictUnder, resolveUnder} from "@/manager/conflicts"
import {copyId} from "@/manager/merge/conflict-names"
import {show} from "@/manager/merge/show"
import {SampleWrites, ShownSamples} from "@/manager/merge/types"
import {planResolve} from "@/manager/planner"
import {Conflict} from "@/manager/types"
import {C1, C2, C3, HIGH, LOW, MIDDLE, sample} from "./merge/show-fixtures"
import {generator, randomLibrary} from "./merge/random-library"
import {seedsFrom} from "./merge/seeds"
import {applied, expectOnlyAsked, expectSame} from "./merge/settle-fixtures"
import {inputOf, thrown} from "./plan-fixtures"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'
const V = 'dddddddd-0000-4000-8000-000000000004'
/** CONFLICT_SEEDS=<first>:<count> runs other seeds than the usual ones. */
const [FIRST, RUNS] = seedsFrom('CONFLICT_SEEDS', '1:600')
const COPY = 'k (conflict 9c0d1e2f).wav'

function library(samples: Record<string, SampleWrites>): ShownSamples {
    return show(new Map(Object.entries(samples)))
}

const told = (samples: Record<string, SampleWrites>): readonly Conflict[] => describeConflicts(library(samples))

describe('each kind of conflict', () => {
    it('edited twice: names the sample and its copies', () => {
        expect(told({[S]: sample({path: 'k.wav', content: [[C1, HIGH], [C2, LOW], [C3, MIDDLE]]})})).toEqual([
            {kind: 'edited-twice', path: 'k.wav', copies: ['k (conflict 5e6f7a8b).wav', COPY]},
        ])
    })

    it('edited twice: names the sample that already is the copy, or the one shown for it', () => {
        const twice = sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]})
        const mine = {[S]: twice, [copyId(S, HIGH.hash)]: sample({path: 'mine.wav', content: HIGH})}
        expect(told(mine)).toEqual([{kind: 'edited-twice', path: 'k.wav', copies: ['mine.wav']}])
        const low = '00000000-0000-4000-8000-000000000000'
        expect(told({...mine, [low]: sample({path: 'MINE.wav', content: HIGH})})).toEqual([
            {kind: 'same-sample', path: 'MINE.wav'},
            {kind: 'edited-twice', path: 'k.wav', copies: ['MINE.wav']},
        ])
    })

    it('moved twice: names the places that it is not at', () => {
        expect(told({[S]: sample({path: [[C1, 'c.wav'], [C2, 'a.wav'], [C3, 'b.wav']]})})).toEqual([
            {kind: 'moved-twice', path: 'a.wav', others: ['b.wav', 'c.wav']},
        ])
    })

    it('moved twice: leaves out the place where it is shown as another sample', () => {
        expect(told({[S]: sample({path: 'k.wav'}), [T]: sample({path: [[C1, 'K.WAV'], [C2, 'K.wav'], [C3, 'z.wav']]})})).toEqual([
            {kind: 'moved-twice', path: 'k.wav', others: ['z.wav']}, {kind: 'same-sample', path: 'k.wav'},
        ])
    })

    it('name taken: names the wanted name and who has it', () => {
        expect(told({[S]: sample({path: 'K.wav'}), [T]: sample({path: 'k.wav', content: HIGH})})).toEqual([
            {kind: 'name-taken', path: 'k (conflict bbbbbbbb).wav', wanted: 'k.wav', holder: 'K.wav'},
        ])
    })

    it('name taken by a folder: names the first sample in it', () => {
        expect(told({[S]: sample({path: 'Drums'}), [T]: sample({path: 'drums/b.wav'}), [U]: sample({path: 'drums/a.wav'})}))
            .toEqual([{kind: 'name-taken', path: 'Drums (conflict aaaaaaaa)', wanted: 'Drums', holder: 'drums/a.wav'}])
    })

    it('the same sample: tells of it once, however many there were', () => {
        const same = sample({path: 'k.wav'})
        expect(told({[S]: same, [T]: same, [U]: same})).toEqual([{kind: 'same-sample', path: 'k.wav'}])
    })

    it('edited and deleted', () => {
        expect(told({[S]: sample({path: 'k.wav', state: [[C1, 'live'], [C2, 'deleted']]})}))
            .toEqual([{kind: 'edited-and-deleted', path: 'k.wav'}])
    })

    it('tells of several on one sample, of a taken name only once, and sorts by path', () => {
        expect(told({
            [S]: sample({path: 'k.wav'}),
            [T]: sample({path: [[C1, 'k.wav'], [C2, 'z.wav']], content: [[C1, MIDDLE], [C2, HIGH]], state: [[C1, 'live'], [C2, 'deleted']]}),
            [U]: sample({path: 'a.wav', state: [[C1, 'live'], [C2, 'deleted']]}),
        })).toEqual([
            {kind: 'edited-and-deleted', path: 'a.wav'},
            {kind: 'edited-twice', path: 'k (conflict bbbbbbbb).wav', copies: [COPY]},
            {kind: 'moved-twice', path: 'k (conflict bbbbbbbb).wav', others: ['z.wav']},
            {kind: 'name-taken', path: 'k (conflict bbbbbbbb).wav', wanted: 'k.wav', holder: 'k.wav'},
            {kind: 'edited-and-deleted', path: 'k (conflict bbbbbbbb).wav'},
        ])
    })
})

describe('what is no conflict', () => {
    it('writes that differ in their change but not in their value', () => {
        const shown = library({[S]: sample({
            path: [[C1, 'k.wav'], [C2, 'k.wav']], content: [[C1, LOW], [C2, LOW]], state: [[C1, 'live'], [C2, 'live']],
        })})
        expect(shown.conflicts.size).toBe(1)
        expect(describeConflicts(shown)).toEqual([])
    })

    it('a sample that every machine deleted, whatever else they did to it', () => {
        expect(told({[S]: sample({
            path: [[C1, 'a.wav'], [C2, 'b.wav']], content: [[C1, LOW], [C2, HIGH]], state: [[C1, 'deleted'], [C2, 'deleted']],
        })})).toEqual([])
    })
})

it('refuses a renamed sample whose name nobody has', () => {
    const shown = library({[S]: sample({path: 'k.wav'}), [T]: sample({path: 'k.wav', content: HIGH})})
    const records = new Map([...shown.records].filter(([id]) => id !== S))
    expect(thrown(() => describeConflicts({records, conflicts: shown.conflicts}))).toMatchObject({code: 'BAD_RECORD', details: [T]})
})

describe('accepting what is shown', () => {
    const shown = library({
        [S]: sample({path: 'Drums/k.wav', content: [[C1, LOW], [C2, HIGH]]}),
        [T]: sample({path: 'Drums', content: MIDDLE}),
        [U]: sample({path: 'Drums/plain.wav'}),
        [V]: sample({path: 'v.wav', state: [[C1, 'live'], [C2, 'deleted']]}),
    })
    const edited: Conflict = {kind: 'edited-twice', path: 'Drums/k.wav', copies: [`Drums/${COPY}`]}
    const taken: Conflict = {kind: 'name-taken', path: 'Drums (conflict bbbbbbbb)', wanted: 'Drums', holder: `Drums/${COPY}`}
    const kept: Conflict = {kind: 'edited-and-deleted', path: 'v.wav'}

    const plan = (path: string) => planResolve({kind: 'resolve', path}, inputOf([...shown.records.values()]), shown.conflicts)

    it.each([
        ['the sample', 'Drums/k.wav', [taken, edited]], ['its copy', `Drums/${COPY}`, [taken, edited]],
        ['the renamed one', 'Drums (conflict bbbbbbbb)', [taken]], ['the folder', 'drums', [taken, edited]],
        ['another', 'v.wav', [kept]], ['everything', '', [taken, edited, kept]],
    ])('lists all that it settles, also outside the path: %s', (_, path, settles) => {
        const {meta, ...rest} = plan(path)
        expect(rest).toMatchObject({settles, deltas: [], ingests: [], skipped: [], needsConfirmation: settles.length > 1})
        expect(meta).toMatchObject({kind: 'resolve', settled: settles})
        expect(meta.path).toBe(path === '' ? undefined : path)
        const {changed} = resolveUnder(shown, path)
        const after = expectOnlyAsked(shown, [], changed)
        expect(describeConflicts(after)).toEqual([taken, edited, kept].filter(conflict => !settles.includes(conflict)))
    })

    it('refuses a path without conflicts, also in a folder whose name is contested, and one without samples', () => {
        expect(thrown(() => plan('Drums/plain.wav'))).toMatchObject({code: 'NOTHING_TO_DO', details: ['Drums/plain.wav']})
        expect(thrown(() => plan('nowhere'))).toMatchObject({code: 'NOT_FOUND', details: ['nowhere']})
        expect(thrown(() => planResolve({kind: 'resolve', path: ''}, inputOf([]), new Map())).code).toBe('NOTHING_TO_DO')
    })
})

it('tells of random libraries whatever is out of the ordinary, and lists exactly what a resolve ends', () => {
    let outside = 0
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
        const random = generator(seed)
        const shown = show(randomLibrary(random))
        try {
            const all = describeConflicts(shown)
            const named = new Set(all.flatMap(conflict => conflict.kind === 'edited-twice' ? conflict.copies : [conflict.path]))
            for (const [id, {copyOf, sameAs}] of shown.conflicts) {
                const at = shown.records.get(sameAs ?? id)?.path ?? ''
                if (copyOf !== undefined || sameAs !== undefined) {
                    expectSame([id, named.has(at)], [id, true])
                }
            }
            for (const path of ['', ...all.map(conflict => conflict.path)]) {
                const {changed, settles} = resolveUnder(shown, path)
                const left = describeConflicts(applied(shown, changed))
                const sorted = (list: readonly Conflict[]) => list.map(conflict => JSON.stringify(conflict)).sort()
                expectSame(sorted([...settles, ...left]), sorted(all))
                expectSame(left.filter(conflict => isConflictUnder(conflict, path)), [])
                outside += settles.filter(conflict => !isConflictUnder(conflict, path)).length
            }
        } catch (error) {
            throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : error}`)
        }
    }
    expect(outside).toBeGreaterThan(0)
})
