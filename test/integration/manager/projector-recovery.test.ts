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
        fs.appendFileSync(path.join(lab.aside, fs.readdirSync(lab.aside)[0], 'notes'), '{"phase":"placing"}\n')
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

test('removes an aside folder that never began, and refuses files nobody can place', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'base')], {'a.wav': 'base'})
    const lost = path.join(lab.aside, '00000000-0000-4000-8000-000000000000')
    fs.mkdirSync(lost, {recursive: true})
    await lab.project(HEAD_1, [record(1, 'a.wav', 'base')], state)
    expect(fs.existsSync(lost)).toBe(false)

    fs.mkdirSync(lost)
    fs.writeFileSync(path.join(lost, '0'), 'whose?')
    await expect(lab.project(HEAD_1, [record(1, 'a.wav', 'base')], state)).rejects.toMatchObject({code: 'BAD_RECORD'})
    expect(fs.readFileSync(path.join(lost, '0'), 'utf8')).toBe('whose?')

    fs.rmSync(path.join(lost, '0'))
    const taken = path.join(lost, 'taken', '0')
    fs.mkdirSync(taken, {recursive: true})
    fs.writeFileSync(path.join(taken, '7'), 'whose?')
    await expect(lab.project(HEAD_1, [record(1, 'a.wav', 'base')], state)).rejects.toMatchObject({code: 'BAD_RECORD'})
    expect(fs.readFileSync(path.join(taken, '7'), 'utf8')).toBe('whose?')

    fs.renameSync(path.join(taken, '7'), path.join(taken, 'probe-left'))
    await lab.project(HEAD_1, [record(1, 'a.wav', 'base')], state)
    expect(fs.existsSync(lost)).toBe(false)
})

test('a change to very many files keeps no more than 250 in a folder while they wait, also when it is stopped and gone on with', async () => {
    const lab = newLab()
    const numbers = Array.from({length: 620}, (_, index) => index)
    const nameIn = (folder: string, number: number): string => `${folder} ${number % 7}/${number}.wav`
    const at = (folder: string) => numbers.map(number => record(number + 1, nameIn(folder, number), `${number}`))
    const state = await lab.given(at('old'), Object.fromEntries(numbers.map(number => [nameIn('old', number), `${number}`])))
    await lab.ingest(...numbers.map(number => `added ${number}`))
    const records = [...at('new'), ...numbers.map(number => record(number + 1001, nameIn('added', number), `added ${number}`))]
    let most = 0
    const look = (): void => {
        const counts = new Map<string, number>()
        for (const name of fs.readdirSync(lab.aside, {recursive: true, encoding: 'utf8'})) {
            counts.set(path.dirname(name), (counts.get(path.dirname(name)) ?? 0) + 1)
        }
        most = Math.max(most, ...counts.values())
    }
    // While they are copied, taken and placed.
    for (const steps of [300, 620 + 615, 620 + 620 + 400]) {
        await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(steps)})).rejects.toThrow('interrupted')
        look()
    }
    expect(most).toBe(250)
    const {state: after} = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual(Object.fromEntries(numbers.flatMap(number =>
        [[nameIn('new', number), `${number}`], [nameIn('added', number), `added ${number}`]])))
    await lab.project(HEAD_2, records, after)
    expect(fs.readdirSync(lab.aside)).toEqual([])
})

test('missing files whose paths the journal swaps come out the same when run again unsaved', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'one'), record(2, 'b.wav', 'two')], {'a.wav': 'one', 'b.wav': 'two'})
    fs.rmSync(path.join(lab.folder, 'a.wav'))
    fs.rmSync(path.join(lab.folder, 'b.wav'))
    const records = [record(1, 'b.wav', 'one'), record(2, 'a.wav', 'two')]
    const first = await lab.project(HEAD_2, records, state)
    const second = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'two', 'b.wav': 'one'})
    expect(described(lab, second.state)).toEqual(described(lab, first.state))
    expect(second).toMatchObject({written: 0, removed: 0, kept: []})
})

test('a new sample at the path of a deleted one whose file was missing is not taken for its edit', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'one')], {'a.wav': 'one'})
    await lab.ingest('three')
    fs.rmSync(path.join(lab.folder, 'a.wav'))
    const records = [record(1, 'a.wav', 'one', true), record(3, 'a.wav', 'three')]
    const first = await lab.project(HEAD_2, records, state)
    // What a lost manifest would leave: the content alone says whose file it is.
    fs.rmSync(lab.aside, {recursive: true, force: true})
    const second = await lab.project(HEAD_2, records, state)
    expect(second.kept).toEqual([])
    expect(described(lab, second.state)).toEqual(described(lab, first.state))
    expect(second.state.entries.get('a.wav')?.id).toBe(record(3, 'a.wav', 'three').id)
})

test('interrupted again after putting an edit beside, a new file is not taken for that edit', async () => {
    const {lab, state} = await stoppedMove('moved')
    lab.write('a.wav', 'something new')
    const records = [record(1, 'b.wav', 'base')]
    await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'something new', 'a (recovered).wav': 'edit', 'b.wav': 'base'})
    expect(result.kept).toEqual(['a (recovered).wav'])
    expect([...result.state.entries.keys()]).toEqual(['b.wav'])
})

test('interrupted again after dropping a stored file, a new file is not taken for its edit', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'base')], {'a.wav': 'base'})
    const records = [record(1, 'b.wav', 'base')]
    await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
    lab.write('a.wav', 'something new')
    await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'something new', 'b.wav': 'base'})
    expect([...result.state.entries.keys()]).toEqual(['b.wav'])
})

test.each([['cut short', 'on'], ['changed', 'ONE']])('a stored copy that is %s does not count as one', async (_, damaged) => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'one'), record(2, 'b.wav', 'one')], {'a.wav': 'one', 'b.wav': 'one'})
    await lab.ingest('new')
    const stored = lab.store.pathOf(hashOf('one'))
    fs.chmodSync(stored, 0o644)
    fs.writeFileSync(stored, damaged)
    const records = [record(2, 'b.wav', 'new')]
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'one', 'b.wav': 'one'})
    expect([...result.kept].sort()).toEqual(['a.wav', 'b.wav'])
    expect(result.removed).toBe(0)
})

test('a stored copy that was changed is not put in the folder, and the rest is', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'old')], {'a.wav': 'old'})
    await lab.ingest('new', 'one', 'two')
    for (const [content, damaged] of [['new', 'NEW'], ['one', 'ONE']]) {
        const stored = lab.store.pathOf(hashOf(content))
        fs.chmodSync(stored, 0o644)
        fs.writeFileSync(stored, damaged)
    }
    const records = [record(1, 'a.wav', 'new'), record(2, 'b.wav', 'one'), record(3, 'c.wav', 'two')]
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'old', 'c.wav': 'two'})
    expect([...result.missing].sort()).toEqual(['a.wav', 'b.wav'])
})

test('a damaged stored copy does not count while recovering either', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'one')], {'a.wav': 'one'})
    await expect(lab.project(HEAD_2, [], state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
    const stored = lab.store.pathOf(hashOf('one'))
    fs.chmodSync(stored, 0o644)
    fs.writeFileSync(stored, 'ONE')
    lab.write('a.wav', 'something new')
    expect((await lab.project(HEAD_2, [], state)).kept).toEqual(['a (recovered).wav'])
    expect(lab.contents()).toEqual({'a.wav': 'something new', 'a (recovered).wav': 'one'})
})

test.each([true, false])('an edited sample with new content elsewhere keeps one entry (same size and time: %s)', async secretly => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'old!')], {'a.wav': 'old!'})
    await lab.ingest('new!')
    if (secretly) {
        lab.editSecretly('a.wav', 'edit')
    } else {
        lab.write('a.wav', 'a longer edit')
    }
    const edit = lab.read('a.wav')
    const records = [record(1, 'b.wav', 'new!')]
    const first = await lab.project(HEAD_2, records, state)
    // The edit goes where its sample goes, and the new content waits.
    expect(lab.contents()).toEqual({'b.wav': edit})
    expect(first).toMatchObject({kept: ['b.wav'], written: 0, removed: 0})
    expect([...first.state.entries].map(([name, entry]) => [name, entry.hash])).toEqual([['b.wav', hashOf('old!')]])
    const second = await lab.project(HEAD_2, records, first.state)
    expect(second).toEqual(first)
})

test('puts a file with a very long name beside', async () => {
    const lab = newLab()
    const long = `${'n'.repeat(246)}.wav`
    const state = await lab.given([record(1, long, 'base')], {[long]: 'base'})
    lab.write(long, 'edit')
    const records = [record(1, 'b.wav', 'base')]
    await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
    lab.write(long, 'something new')
    const {kept} = await lab.project(HEAD_2, records, state)
    expect(kept).toEqual([`${'n'.repeat(239)} (recovered).wav`])
    expect(lab.read(kept[0])).toBe('edit')
})

test('a new file at the path of a sample that was already removed is not taken for its edit', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'one'), record(2, 'b.wav', 'two')], {'a.wav': 'one', 'b.wav': 'two'})
    // Two moved, one removed.
    await expect(lab.project(HEAD_2, [], state, {onStep: stopAfter(3)})).rejects.toThrow('interrupted')
    lab.write('a.wav', 'something new')
    const result = await lab.project(HEAD_2, [], state)
    expect(lab.contents()).toEqual({'a.wav': 'something new'})
    expect(result.kept).toEqual([])
    expect(result.state.entries.size).toBe(0)
})

test('an added file that was edited before its placing was completed keeps its base hash', async () => {
    const lab = newLab()
    await lab.ingest('one', 'two')
    const records = [record(1, 'a.wav', 'one'), record(2, 'b.wav', 'two')]
    const none: FolderState = {applied: null, entries: new Map()}
    // Two staged, one placed, and the other cut short when it had two names.
    await expect(lab.project(HEAD_2, records, none, {onStep: stopAfter(3)})).rejects.toThrow('interrupted')
    const [dir] = fs.readdirSync(lab.aside)
    fs.linkSync(path.join(lab.aside, dir, 'new', '0', '1'), path.join(lab.folder, 'b.wav'))
    lab.write('b.wav', 'edit')
    const result = await lab.project(HEAD_2, records, none)
    expect(lab.contents()).toEqual({'a.wav': 'one', 'b.wav': 'edit'})
    expect(result.state.entries.get('b.wav')?.hash).toBe(hashOf('two'))
})

test('a sample whose file turns out edited does not also take over another file', async () => {
    const lab = newLab()
    const state = await lab.given([record(1, 'a.wav', 'one')], {'a.wav': 'one'})
    lab.editSecretly('a.wav', 'ONE')
    lab.write('b.wav', 'one')
    const records = [record(1, 'b.wav', 'one')]
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'ONE', 'b.wav': 'one'})
    expect([...result.kept].sort()).toEqual(['a.wav', 'b.wav'])
    expect([...result.state.entries.keys()]).toEqual(['a.wav'])
    const again = await lab.project(HEAD_2, records, result.state)
    expect(again.state).toEqual(result.state)
    expect(again.kept).toEqual(['b.wav'])
})

test.each(['before it was taken', 'after it was returned'])(
    'a sample whose file is edited %s does not keep another file that was taken over', async when => {
        const lab = newLab()
        const state = await lab.given([record(1, 'a.wav', 'one')], {'a.wav': 'one'})
        lab.write('b.wav', 'one')
        const records = [record(1, 'b.wav', 'one')]
        await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
        if (when === 'before it was taken') {
            // As if it had been stopped just before the first move instead of just after.
            fs.renameSync(lab.asideFiles()[0], path.join(lab.folder, 'a.wav'))
        } else {
            await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
        }
        expect(lab.contents()).toEqual({'a.wav': 'one', 'b.wav': 'one'})
        lab.write('a.wav', 'edit')
        const result = await lab.project(HEAD_2, records, state)
        expect(lab.contents()).toEqual({'a.wav': 'edit', 'b.wav': 'one'})
        expect([...result.state.entries.keys()]).toEqual(['a.wav'])
        expect(result.kept).toEqual(['b.wav'])
        const again = await lab.project(HEAD_2, records, result.state)
        expect(again).toMatchObject({kept: ['b.wav'], state: result.state})
    })

test('notes that were cut off do not spoil those written after them', async () => {
    const lab = newLab()
    const samples = [record(1, 'a.wav', 'one'), record(2, 'b.wav', 'two')]
    const state = await lab.given(samples, {'a.wav': 'one', 'b.wav': 'two'})
    const records = samples.map(sample => ({...sample, deleted: true}))
    // Both are taken out and the first is removed.
    await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(3)})).rejects.toThrow('interrupted')
    const [dir] = fs.readdirSync(lab.aside)
    const cutOff = () => fs.appendFileSync(path.join(lab.aside, dir, 'notes'), '\n{"index":1,"goes":"besi')
    cutOff()
    lab.write('a.wav', 'something new')
    // Stopped again when the second is back. Only the note after the cut tells it from the one removed.
    await expect(lab.project(HEAD_2, records, state, {onStep: stopAfter(1)})).rejects.toThrow('interrupted')
    expect(lab.contents()).toEqual({'a.wav': 'something new', 'b.wav': 'two'})
    cutOff()
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'a.wav': 'something new'})
    expect(result.state.entries.size).toBe(0)
})
