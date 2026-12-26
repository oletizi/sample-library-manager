import {toLibraryPath} from "@/manager/paths"
import {planRecord} from "@/manager/record-planner"
import {edit, inputOf, sample, thrown, uuid} from "./plan-fixtures"

const record = (...paths: string[]) => paths.length ? {kind: 'record', paths} as const : {kind: 'record'} as const
const sourceOf = (path: string) => `/lib/${path}`
const settled: ReadonlySet<string> = new Set<string>()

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
            ['A.wav', 'B', 'New.wav'].map(path => ({path, reason: 'sample-there'})))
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

    test.each([
        ['an unknown file', {unknown: ['Drums']}, []],
        ['an unsupported one', {unsupported: ['Drums']}, []],
        ['an edited one of another sample', {edited: [edit(2, 'Drums')]}, [sample(2, 'elsewhere', 9)]],
    ])('has no name for a copy when %s stands where its folder must be', (_, scan, others) => {
        const edited = [edit(1, 'Old/k.wav'), ...('edited' in scan ? scan.edited : [])]
        const input = inputOf([sample(1, 'Drums/k.wav', 2), ...others], {...scan, edited})
        const plan = planRecord(record(), input, sourceOf, settled)
        expect(plan.skipped).toContainEqual({path: 'Old/k.wav', reason: 'path-taken'})
        expect(plan.ingests.map(i => i.source)).not.toContain('/lib/Old/k.wav')
        expect(thrown(() => planRecord(record('Old/k.wav'), input, sourceOf, settled)))
            .toMatchObject({code: 'PATH_TAKEN', details: ['Old/k.wav']})
    })

    test('numbers very many copies of one name without searching from the start each time', () => {
        const n = 20000
        const input = inputOf([sample(1, 'k.wav', 2)],
            {edited: Array.from({length: n}, (_, i) => edit(1, `old/${i}.wav`))})
        const started = Date.now()
        const plan = planRecord(record(), input, sourceOf, settled)
        expect(plan.ingests[n - 1].record.path).toBe(`k (edited copy ${n}).wav`)
        expect(Date.now() - started).toBeLessThan(5000)
    })

    test.each([
        ['a long name', `${'x'.repeat(250)}.wav`, `${'x'.repeat(226)} (edited copy).wav`],
        ['a name in another script', `${'\u4f60'.repeat(83)}.wav`, `${'\u4f60'.repeat(75)} (edited copy).wav`],
        ['a long name with only a dot in it', `a.${'x'.repeat(250)}`, `a.${'x'.repeat(228)} (edited copy)`],
    ])('shortens %s where the words for a copy would make it too long', (_, name, copy) => {
        const input = inputOf([sample(1, `Drums/${name}`, 9)], {edited: [edit(1, `Drums/${name}`), edit(1, 'other.wav')]})
        const paths = planRecord(record(), input, sourceOf, settled).ingests.map(i => i.record.path)
        expect(paths[0]).toBe(`Drums/${copy}`)
        expect(paths[1]).toBe(`Drums/${copy.replace('copy)', 'copy 2)')}`)
        paths.forEach(at => expect(toLibraryPath(at)).toBe(at))
        // One that has its name already keeps it.
        const again = inputOf([sample(1, `Drums/${name}`, 9)], {edited: [edit(1, `Drums/${copy}`)]})
        expect(planRecord(record(), again, sourceOf, settled).ingests[0].record.path).toBe(`Drums/${copy}`)
    })

    test('waits for a stray edit while the file of the sample itself is still changing', () => {
        const input = inputOf([sample(1, 'k.wav')], {edited: [edit(1, 'K.wav'), edit(1, 'stray.wav')]})
        for (const op of [record(), record('stray.wav')]) {
            const plan = planRecord(op, input, sourceOf, new Set(['K.wav']))
            expect(plan.ingests).toEqual([])
            expect(plan.skipped).toContainEqual({path: 'stray.wav', reason: 'still-changing'})
        }
    })

    test('refuses a named unsupported file whose name no library path can have', () => {
        const input = inputOf([], {unsupported: ['d/line\nbreak']})
        expect(thrown(() => planRecord(record('d/line\nbreak'), input, sourceOf, settled)))
            .toMatchObject({code: 'UNSUPPORTED_FILE', details: ['d/line\nbreak']})
    })

    test('asks for confirmation above 100 files', () => {
        const input = inputOf([], {unknown: Array.from({length: 101}, (_, i) => `${i}.wav`)})
        expect(planRecord(record(), input, sourceOf, settled).needsConfirmation).toBe(true)
    })
})
