import fs from "node:fs"
import path from "node:path"
import {FolderState, isEdited, loadState, saveState} from "@/manager/folder-state"
import {Projection, StepListener} from "@/manager/projector"
import {LibraryPath, SampleRecord} from "@/manager/types"
import {createSampleFolder, HEAD_1, HEAD_2, hashOf, record, SampleFolder} from "./sample-folder"

const labs: SampleFolder[] = []

function newLab(): SampleFolder {
    const lab = createSampleFolder()
    labs.push(lab)
    return lab
}

afterEach(() => labs.splice(0).forEach(lab => lab.remove()))

/** Stops the work after a number of steps, as a crash there would. */
function stopAfter(count: number): StepListener {
    let left = count
    return () => {
        if (--left === 0) {
            throw new Error('interrupted')
        }
    }
}

const BEFORE: Record<LibraryPath, string> = {
    'stay.wav': 'stay',
    'From/moved.wav': 'moved',
    'From/moved and edited.wav': 'base',
    'x.wav': 'was x',
    'y.wav': 'was y',
    'Old/deleted.wav': 'deleted',
    'replaced.wav': 'first',
    'kept.wav': 'kept1',
    'lower/case.wav': 'case',
}

const AFTER: readonly SampleRecord[] = [
    record(1, 'stay.wav', 'stay'),
    record(2, 'To/moved.wav', 'moved'),
    record(3, 'To/moved and edited.wav', 'base'),
    record(4, 'y.wav', 'was x'),
    record(5, 'x.wav', 'was y'),
    record(6, 'Old/deleted.wav', 'deleted', true),
    record(7, 'replaced.wav', 'second'),
    record(8, 'kept.wav', 'kept2'),
    record(9, 'Lower/case.wav', 'case'),
    record(10, 'New/added.wav', 'added'),
]

const EXPECTED = {
    'stay.wav': 'stay', 'To/moved.wav': 'moved', 'To/moved and edited.wav': 'unrecorded edit', 'x.wav': 'was y',
    'y.wav': 'edited x', 'replaced.wav': 'second', 'kept.wav': 'edit!', 'Lower/case.wav': 'case',
    'New/added.wav': 'added',
}

/** Every kind of change at once, with edits in a moved, a swapped and a replaced file. */
async function scenario(): Promise<{lab: SampleFolder; state: FolderState}> {
    const lab = newLab()
    const records = Object.entries(BEFORE).map(([name, content], index) => record(index + 1, name, content))
    const state = await lab.given(records, BEFORE)
    await lab.ingest('second', 'kept2', 'added')
    lab.write('From/moved and edited.wav', 'unrecorded edit')
    lab.write('x.wav', 'edited x')
    lab.editSecretly('kept.wav', 'edit!')
    return {lab, state}
}

/** What matters in a state: times differ from run to run, so only whether they match the disk. */
function described(lab: SampleFolder, {applied, entries}: FolderState): object {
    return {
        applied,
        entries: [...entries].sort(([a], [b]) => a < b ? -1 : 1).map(([name, entry]) => {
            const {size, mtimeMs} = fs.statSync(path.join(lab.folder, name))
            const time = isEdited(entry) ? 'edited' : entry.mtimeMs === mtimeMs && entry.size === size ? 'fresh' : 'stale'
            return {name, id: entry.id, hash: entry.hash, time}
        }),
    }
}

function check(lab: SampleFolder, result: Projection, whole: object): void {
    expect(lab.contents()).toEqual(EXPECTED)
    expect(fs.readdirSync(lab.folder).sort()).toEqual(['Lower', 'New', 'To', 'kept.wav', 'replaced.wav',
        'stay.wav', 'x.wav', 'y.wav'])
    expect(described(lab, result.state)).toEqual(whole)
    expect(result.kept).toEqual(['kept.wav'])
    expect(lab.asideFiles()).toEqual([])
}

async function uninterrupted(): Promise<{steps: number; whole: object}> {
    const {lab, state} = await scenario()
    let steps = 0
    const result = await lab.project(HEAD_2, AFTER, state, {onStep: () => steps++})
    const whole = described(lab, result.state)
    check(lab, result, whole)
    expect(result.state.entries.get('To/moved and edited.wav')?.hash).toBe(hashOf('base'))
    expect(result.state.entries.get('y.wav')?.hash).toBe(hashOf('was x'))
    expect(result.state.entries.get('kept.wav')?.hash).toBe(hashOf('kept1'))
    return {steps, whole}
}

test('interrupted after any file operation, a second run finishes with the same folder and state', async () => {
    const {steps, whole} = await uninterrupted()
    expect(steps).toBeGreaterThan(20)
    for (let count = 1; count <= steps; count++) {
        const {lab, state} = await scenario()
        await expect(lab.project(HEAD_2, AFTER, state, {onStep: stopAfter(count)})).rejects.toThrow('interrupted')
        check(lab, await lab.project(HEAD_2, AFTER, state), whole)
    }
}, 120000)

test('interrupted again while recovering, a third run finishes with the same folder and state', async () => {
    const {steps, whole} = await uninterrupted()
    for (let first = 4; first <= steps; first += 3) {
        for (let second = 1; second <= 13; second += 3) {
            const {lab, state} = await scenario()
            await expect(lab.project(HEAD_2, AFTER, state, {onStep: stopAfter(first)})).rejects.toThrow('interrupted')
            // Late interruptions leave less to do, so the second run may finish without being stopped.
            await lab.project(HEAD_2, AFTER, state, {onStep: stopAfter(second)}).catch((e: unknown) =>
                expect(e).toMatchObject({message: 'interrupted'}))
            check(lab, await lab.project(HEAD_2, AFTER, state), whole)
        }
    }
}, 120000)

const STEPS = ['staged', 'moved', 'removed', 'placed'] as const

test.each(STEPS)('interrupted at %s, a second run finishes with the same folder', async phase => {
    const {whole} = await uninterrupted()
    const {lab, state} = await scenario()
    await expect(lab.project(HEAD_2, AFTER, state, {
        onStep: step => {
            if (step === phase) {
                throw new Error('interrupted')
            }
        },
    })).rejects.toThrow('interrupted')
    check(lab, await lab.project(HEAD_2, AFTER, state), whole)
})

test('finished but not saved, a second run gives the same state', async () => {
    const {whole} = await uninterrupted()
    const {lab, state} = await scenario()
    await lab.project(HEAD_2, AFTER, state)
    check(lab, await lab.project(HEAD_2, AFTER, state), whole)
})

test('once the state is saved, the notes of the projection are discarded', async () => {
    const {lab, state} = await scenario()
    const {state: result} = await lab.project(HEAD_2, AFTER, state)
    const file = path.join(lab.root, 'state')
    await saveState(file, result)
    const saved = await loadState(file)
    expect(saved).toEqual(result)
    expect(fs.readdirSync(lab.aside)).toHaveLength(1)
    const again = await lab.project(HEAD_2, AFTER, result)
    expect(again.state).toEqual(result)
    expect(fs.readdirSync(lab.aside)).toEqual([])
})

test('after an interruption, the journal may have moved on', async () => {
    const {lab, state} = await scenario()
    const {steps} = await uninterrupted()
    await expect(lab.project(HEAD_2, AFTER, state, {onStep: stopAfter(steps - 3)})).rejects.toThrow('interrupted')
    const result = await lab.project('3'.repeat(40), [record(3, 'Third/e.wav', 'base'), record(4, 'x.wav', 'was x')], state)
    expect(lab.contents()).toEqual({'Third/e.wav': 'unrecorded edit', 'x.wav': 'edited x', 'kept.wav': 'edit!'})
    expect(result.state.entries.get('Third/e.wav')?.hash).toBe(hashOf('base'))
    expect(result.state.entries.get('x.wav')?.hash).toBe(hashOf('was x'))
})

/** A moved file with an edit, stopped when it is in aside: before placing began, or after. */
async function stoppedMove(phase: 'moved' | 'removed'): Promise<{lab: SampleFolder; state: FolderState}> {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'base'), record(2, 'gone.wav', 'gone')],
        {'a.wav': 'base', 'gone.wav': 'gone'})
    lab.write('a.wav', 'edit')
    await expect(lab.project(HEAD_2, [record(1, 'b.wav', 'base')], state, {
        onStep: step => {
            if (step === phase) {
                throw new Error('interrupted')
            }
        },
    })).rejects.toThrow('interrupted')
    expect(lab.asideFiles()).toHaveLength(1)
    return {lab, state}
}

test('puts a file beside its old path if that is occupied, and never drops an edit', async () => {
    const {lab, state} = await stoppedMove('moved')
    lab.write('a.wav', 'something new')
    lab.write('a (recovered).wav', 'mine too')
    const result = await lab.project(HEAD_2, [record(1, 'b.wav', 'base')], state)
    expect(result.kept).toEqual(['a (recovered 2).wav'])
    expect(lab.contents()).toEqual({
        'a.wav': 'something new', 'a (recovered).wav': 'mine too', 'a (recovered 2).wav': 'edit', 'b.wav': 'base',
    })
})

test('drops a file whose old path is occupied if it is unchanged and stored', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'base')], {'a.wav': 'base'})
    await expect(lab.project(HEAD_2, [record(1, 'b.wav', 'base')], state, {onStep: stopAfter(1)})).rejects.toThrow()
    lab.write('a.wav', 'something new')
    const result = await lab.project(HEAD_2, [record(1, 'b.wav', 'base')], state)
    expect(result.kept).toEqual([])
    expect(lab.contents()).toEqual({'a.wav': 'something new', 'b.wav': 'base'})
})

test.each(['old', 'new'])('a move cut short when the file had two names is completed at the %s path', async place => {
    const {lab, state} = await stoppedMove(place === 'old' ? 'moved' : 'removed')
    if (place === 'new') {
        // As it is once placing has begun.
        fs.writeFileSync(path.join(path.dirname(lab.asideFiles()[0]), 'settled.json'), '{"back":[]}')
    }
    fs.linkSync(lab.asideFiles()[0], path.join(lab.folder, place === 'old' ? 'a.wav' : 'b.wav'))
    const result = await lab.project(HEAD_2, [record(1, 'b.wav', 'base')], state)
    expect(result.kept).toEqual([])
    expect(lab.contents()).toEqual({'b.wav': 'edit'})
    expect(lab.asideFiles()).toEqual([])
    expect(result.state.entries.get('b.wav')?.hash).toBe(hashOf('base'))
})

test('a base hash survives when the same head is projected again and that is not saved', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'base')], {'a.wav': 'base'})
    lab.write('a.wav', 'edit')
    lab.write('b.wav', 'in the way')
    const blocked = await lab.project(HEAD_1, [record(1, 'b.wav', 'base')], state)
    expect(blocked.kept).toEqual(['b.wav'])
    fs.rmSync(path.join(lab.folder, 'b.wav'))
    // The state already names this head, although the move below is not in it.
    await lab.project(HEAD_1, [record(1, 'b.wav', 'base')], blocked.state)
    const result = await lab.project(HEAD_1, [record(1, 'b.wav', 'base')], blocked.state)
    expect(result.kept).toEqual([])
    expect(lab.contents()).toEqual({'b.wav': 'edit'})
    expect(result.state.entries.get('b.wav')?.hash).toBe(hashOf('base'))
})

test('removes staging left by an interrupted projection, and refuses files nobody can place', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'base')], {'a.wav': 'base'})
    fs.mkdirSync(path.join(lab.staging, 'project-old', 'files'), {recursive: true})
    const lost = path.join(lab.aside, '00000000-0000-4000-8000-000000000000')
    fs.mkdirSync(lost, {recursive: true})
    await lab.project(HEAD_1, [record(1, 'a.wav', 'base')], state)
    expect(fs.readdirSync(lab.staging)).toEqual([])
    expect(fs.existsSync(lost)).toBe(false)

    fs.mkdirSync(lost)
    fs.writeFileSync(path.join(lost, '0'), 'whose?')
    await expect(lab.project(HEAD_1, [record(1, 'a.wav', 'base')], state)).rejects.toMatchObject({code: 'BAD_RECORD'})
    expect(fs.readFileSync(path.join(lost, '0'), 'utf8')).toBe('whose?')
})
