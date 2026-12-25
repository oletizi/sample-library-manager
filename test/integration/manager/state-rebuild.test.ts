/** What happens when the note of what the tool wrote to the sample folder is lost or damaged. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SampleLibrary} from "@/manager/sample-library"
import {OperationKind, runAndKill} from "./kill-switch"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, runner, stoppingAt} from "./library-lab"
import {hashOf} from "./sample-folder"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

let lab: LibraryLab
let state: string
beforeEach(() => {
    lab = createLibraryLab()
    state = path.join(lab.data, 'folder-state')
})
afterEach(() => lab.cleanUp())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const CLEAN = {missing: [], edited: [], unknown: [], unsupported: []}

const record = (library: SampleLibrary): Promise<unknown> => carryOut(library, {kind: 'record'})

test('unchanged files are recognised by content, without reading the history', async () => {
    let histories = 0
    const counting: CommandRunner = {
        run: (command, args, options) => {
            histories += args.includes('diff-tree') ? 1 : 0
            return runner.run(command, args, options)
        },
    }
    await lab.init(FILES)
    fs.rmSync(state)
    fs.utimesSync(path.join(lab.folder, 'Bass/sub.wav'), 1, 1)
    const library = await lab.open({runner: counting})
    expect(await library.status()).toMatchObject({pending: true, scan: CLEAN})
    expect(await library.finishPending()).toMatchObject({affected: 0, kept: []})
    expect(histories).toBeLessThanOrEqual(1)
    expect(await library.status()).toMatchObject({pending: false, scan: CLEAN})
    expect(lab.snapshot()).toEqual(FILES)
    lab.write('Drums/kick.wav', 'kick 2')
    await record(library)
    expect(await listed(library)).toEqual(hashes({...FILES, 'Drums/kick.wav': 'kick 2'}))
})

test('a differing file is an edit of the only version there was, so recording it is an ordinary edit', async () => {
    const library = await lab.init(FILES)
    lab.write('Drums/kick.wav', 'mine')
    fs.rmSync(state)
    expect((await library.status()).scan.edited).toMatchObject([{path: 'Drums/kick.wav', base: {hash: hashOf('kick')}}])
    await record(library)
    const all = {...FILES, 'Drums/kick.wav': 'mine'}
    expect(lab.snapshot()).toEqual(all)
    expect(await listed(library)).toEqual(hashes(all))
})

test('with several versions nobody knows which one was edited, so recording it keeps both', async () => {
    const library = await lab.init(FILES)
    lab.write('Drums/kick.wav', 'kick 2')
    await record(library)
    lab.write('Drums/kick.wav', 'mine')
    fs.rmSync(state)
    expect(await library.finishPending()).toMatchObject({kept: ['Drums/kick.wav']})
    expect(lab.read('Drums/kick.wav')).toBe('mine')
    await record(library)
    const all = {...FILES, 'Drums/kick.wav': 'kick 2', 'Drums/kick (edited copy).wav': 'mine'}
    expect(lab.snapshot()).toEqual(all)
    expect(await listed(library)).toEqual(hashes(all))
})

test('an older version of the sample is known content, and is brought up to date', async () => {
    const library = await lab.init(FILES)
    lab.write('Drums/kick.wav', 'kick 2')
    await record(library)
    lab.write('Drums/kick.wav', 'kick')
    fs.rmSync(state)
    expect((await library.status()).scan).toEqual(CLEAN)
    expect(await library.finishPending()).toMatchObject({kept: []})
    expect(lab.read('Drums/kick.wav')).toBe('kick 2')
})

test('new files stay unknown, missing ones are put back, and another sample\'s content is an edit', async () => {
    const library = await lab.init(FILES)
    lab.write('new.wav', 'new')
    lab.remove('Bass/sub.wav')
    lab.write('Drums/kick.wav', 'snare')
    fs.rmSync(state)
    await library.finishPending()
    expect(lab.snapshot()).toEqual({...FILES, 'Drums/kick.wav': 'snare', 'new.wav': 'new'})
    expect((await library.status()).scan)
        .toMatchObject({missing: [], edited: [{path: 'Drums/kick.wav'}], unknown: ['new.wav']})
})

test('a damaged state file is kept under another name', async () => {
    const library = await lab.init(FILES)
    const damaged = fs.readFileSync(state, 'utf8').slice(0, -10)
    fs.writeFileSync(state, damaged)
    lab.write('Drums/kick.wav', 'mine')
    expect(await library.status()).toMatchObject({pending: true, scan: {edited: [{path: 'Drums/kick.wav'}]}})
    expect(fs.readFileSync(state, 'utf8')).toBe(damaged)
    await library.finishPending()
    expect(lab.read('Drums/kick.wav')).toBe('mine')
    const others = fs.readdirSync(lab.data).filter(name => name.startsWith('folder-state.'))
    expect(others.map(name => fs.readFileSync(path.join(lab.data, name), 'utf8'))).toEqual([damaged])
    expect(await library.status()).toMatchObject({pending: false})
})

describe('lost after a change was recorded but before the folder followed', () => {
    test('an edited copy just recorded is not taken for an unrecorded edit', async () => {
        const library = await lab.init(FILES)
        lab.write('Drums/kick.wav', 'kick 2')
        await record(library)
        const [{id}] = await library.log()
        lab.write('Drums/kick.wav', 'mine')
        await carryOut(library, {kind: 'undo', change: id})
        await expect(record(await lab.open(stoppingAt('committed')))).rejects.toThrow('stop')
        fs.rmSync(state)
        expect(await library.finishPending()).toMatchObject({kept: []})
        expect(lab.snapshot()).toEqual({...FILES, 'Drums/kick (edited copy).wav': 'mine'})
    })
})

test('the notes of the last change still tell which version was edited, also if rebuilding is interrupted', async () => {
    const library = await lab.init(FILES)
    lab.write('Drums/kick.wav', 'kick 2')
    await record(library)
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    lab.write('Kit/kick.wav', 'mine')
    fs.rmSync(state)
    // Just after the rebuilt state got its name, and before the notes are discarded.
    expect(await runAndKill({left: 1, afterwards: true, only: ['rename']}, () => library.finishPending())).toBe(true)
    expect(fs.existsSync(state)).toBe(true)
    await library.finishPending()
    expect((await library.status()).scan)
        .toMatchObject({edited: [{path: 'Kit/kick.wav', base: {hash: hashOf('kick 2')}}], unknown: []})
})

test('they also tell whose files a delete that never reached the folder is about', async () => {
    const library = await lab.init(FILES)
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    await expect(carryOut(await lab.open(stoppingAt('committed')), {kind: 'delete', path: 'Kit'})).rejects.toThrow('stop')
    fs.rmSync(state)
    expect(await library.finishPending()).toMatchObject({kept: []})
    expect(lab.snapshot()).toEqual({'Bass/sub.wav': 'sub'})
})

test('a file of a deleted sample that the owner put back is not taken away again', async () => {
    const library = await lab.init(FILES)
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    lab.remove('Kit/kick.wav')
    await carryOut(library, {kind: 'delete', path: 'Kit/kick.wav'})
    lab.write('Kit/kick.wav', 'kick')
    fs.rmSync(state)
    await library.finishPending()
    expect(lab.read('Kit/kick.wav')).toBe('kick')
    expect((await library.status()).scan.unknown).toEqual(['Kit/kick.wav'])
})

test('a new file at the path a sample was moving to is not taken for its file', async () => {
    const library = await lab.init(FILES)
    const plan = await library.plan({kind: 'move', from: 'Drums', to: 'Kit'})
    await expect((await lab.open(stoppingAt('committed'))).apply(plan)).rejects.toThrow('stop')
    // The first rename writes the notes, the second takes a file out of the folder.
    expect(await runAndKill({left: 2, afterwards: true, only: ['rename']}, () => library.finishPending())).toBe(true)
    lab.write('Kit/kick.wav', 'mine')
    fs.rmSync(state)
    expect(await library.finishPending()).toMatchObject({kept: ['Kit/kick.wav']})
    expect(lab.snapshot()).toEqual({'Bass/sub.wav': 'sub', 'Drums/kick.wav': 'kick', 'Kit/kick.wav': 'mine', 'Kit/snare.wav': 'snare'})
    expect((await library.status()).scan).toMatchObject({edited: [], unknown: ['Kit/kick.wav']})
})

/**
 * The state is lost while files are in the aside folder. Whatever the moment, the owner's edit must be in the
 * folder in the end, belong to its sample, and the rest must follow the journal.
 */
describe.each(['move', 'delete'] as const)('lost while a %s was in the middle', kind => {
    const places: [OperationKind, number][] = [['rename', 2], ['rename', 3], ['rename', 4],
        ['unlink', 1], ['unlink', 2], ['link', 1], ['link', 2], ['link', 3]]
    test.each(places)('at %s number %i', async (only, left) => {
        const library = await lab.init({...FILES, 'Drums/tom.wav': 'tom'})
        lab.write('Drums/tom.wav', 'tom 2')
        await record(library)
        const plan = await library.plan(kind === 'move'
            ? {kind, from: 'Drums', to: 'Kit'} : {kind, path: 'Drums'})
        // Made after the plan, which would refuse to delete it.
        lab.write('Drums/tom.wav', 'mine')

        let committed = false
        const dying = await lab.open({onStep: step => {
            committed = committed || step === 'committed'
        }})
        // Kills are counted from the start of apply, so the plan is applied up to its commit first.
        await expect((await lab.open(stoppingAt('committed'))).apply(plan)).rejects.toThrow('stop')
        await runAndKill({left, afterwards: left % 2 === 0, only: [only]}, () => dying.finishPending())
        expect(committed).toBe(false)
        fs.rmSync(state, {force: true})

        // And again while that is being put right.
        await runAndKill({left: 2, afterwards: true, only: ['rename', 'link', 'unlink']}, () => library.finishPending())
        await library.finishPending()
        const status = await library.status()
        expect(status).toMatchObject({pending: false, scan: {missing: []}})
        const found = lab.snapshot()
        expect(Object.values(found)).toContain('mine')
        const inAside = fs.readdirSync(path.join(lab.data, 'aside'), {recursive: true, encoding: 'utf8'})
            .filter(name => /^[^/]+\/[0-9]+$/.test(name))
        expect(inAside).toEqual([])
        const wanted = await listed(library)
        for (const [name, hash] of Object.entries(wanted)) {
            expect({name, hash: hashOf(found[name])}).toEqual({name, hash: name === 'Kit/tom.wav' ? hashOf('mine') : hash})
        }
        const others = Object.keys(found).filter(name => !(name in wanted))
        expect(others).toEqual(kind === 'move' ? [] : ['Drums/tom.wav'])
        if (kind === 'move') {
            // The base is not forgotten: 'tom 2' was edited, so this is an ordinary edit.
            expect(status.scan.edited).toMatchObject([{path: 'Kit/tom.wav', base: {hash: hashOf('tom 2')}}])
        }
    })
})
