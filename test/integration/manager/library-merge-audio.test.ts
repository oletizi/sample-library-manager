/** Merging when audio is lacking, or was edited in a way that only reading it shows. */
import fs from "node:fs"
import path from "node:path"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {carryOut, Contents, createLibraryLab, LibraryLab, stoppingAt, stopped} from "./library-lab"
import {hashOf} from "./sample-folder"
import {createTwin, deliver, edit, expectBoth, mergeOnly, pull, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const RECORD: Operation = {kind: 'record'}

let ours: LibraryLab
let theirs: LibraryLab
let library: SampleLibrary
let other: SampleLibrary

beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
    library = await ours.open()
    other = await theirs.open()
})
afterEach(() => {
    ours.cleanUp()
    theirs.cleanUp()
})

const expectAlike = (files: Contents): Promise<void> => expectBoth([ours, theirs], files)

describe('audio that the store lacks', () => {
    it('is missing, stops nothing else, and arrives with a later change', async () => {
        await edit(theirs, 'Drums/kick.wav', 'kick 2')
        await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Drums'})
        await carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})
        const result = await mergeOnly(ours, theirs)
        expect([...result.missing].sort()).toEqual(['Kit/hat.wav', 'Kit/kick.wav'])
        expect(result.kept).toEqual([])
        expect(ours.snapshot()).toEqual({'Kit/kick.wav': 'kick', 'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub'})
        expect((await library.status()).waiting).toEqual(['Kit/hat.wav', 'Kit/kick.wav'])

        // What does not need the audio can be changed all the same.
        const moved = await carryOut(library, {kind: 'move', from: 'Kit/kick.wav', to: 'kick.wav'})
        expect([...moved.missing].sort()).toEqual(['Kit/hat.wav', 'kick.wav'])
        expect(ours.read('kick.wav')).toBe('kick')

        deliver(theirs, ours)
        expect(await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})).toMatchObject({missing: []})
        await pull(theirs, ours)
        await expectAlike({'kick.wav': 'kick 2', 'Kit/hat.wav': 'hat', 'Kit/snare.wav': 'snare', 'Low/sub.wav': 'sub'})
    })

    it('leaves an edit made on the old version alone when it arrives', async () => {
        await edit(theirs, 'Drums/kick.wav', 'kick 2')
        await mergeOnly(ours, theirs)
        ours.write('Drums/kick.wav', 'mine')
        deliver(theirs, ours)
        await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
        expect(ours.read('Drums/kick.wav')).toBe('mine')
        await carryOut(library, RECORD)
        expect(ours.snapshot()).toEqual({'Drums/kick.wav': 'kick 2', 'Drums/kick (edited copy).wav': 'mine',
            'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub'})
    })
})

describe('an edit that left the size and time as they were', () => {
    it.each(['moved', 'edited', 'deleted'])('is kept by a merge of a sample that was %s', async how => {
        if (how === 'moved') {
            await carryOut(other, {kind: 'move', from: 'Drums/kick.wav', to: 'kick.wav'})
        } else if (how === 'edited') {
            await edit(theirs, 'Drums/kick.wav', 'theirs')
        } else {
            await carryOut(other, {kind: 'delete', path: 'Drums/kick.wav'})
        }
        ours.editSecretly('Drums/kick.wav', 'mine')
        await pull(ours, theirs)
        const name = how === 'moved' ? 'kick.wav' : 'Drums/kick.wav'
        expect(ours.read(name)).toBe('mine')
        fs.utimesSync(path.join(ours.folder, name), 1, 1)
        expect((await library.status()).scan.edited).toMatchObject([{path: name, base: {hash: hashOf('kick')}}])
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        await expectAlike(ours.snapshot())
        expect(Object.values(ours.snapshot())).toEqual(expect.arrayContaining(how === 'edited' ? ['mine', 'theirs'] : ['mine']))
    })
})

describe('the state is lost after the folder followed a merge that deleted a sample', () => {
    async function followAndLose(): Promise<void> {
        await carryOut(other, {kind: 'delete', path: 'Drums/kick.wav'})
        await carryOut(other, {kind: 'move', from: 'Bass/sub.wav', to: 'sub.wav'})
        await stopped(pull(ours, theirs, stoppingAt('projected')))
        fs.rmSync(stateOf(ours))
    }

    it('an edit of that sample is still one', async () => {
        const id = (await library.list()).find(record => record.path === 'Drums/kick.wav')?.id
        ours.write('Drums/kick.wav', 'mine')
        // From this change on the folder's state has the edit, so the notes of the next one do not mention it.
        await carryOut(library, {kind: 'move', from: 'Drums/snare.wav', to: 'snare.wav'})
        await followAndLose()
        const base = {id, hash: hashOf('kick')}
        expect((await library.status()).scan).toMatchObject({unknown: [], edited: [{path: 'Drums/kick.wav', base}]})
        await library.finishPending()
        expect((await library.status()).scan).toMatchObject({unknown: [], edited: [{path: 'Drums/kick.wav', base}]})
        expect(ours.read('Drums/kick.wav')).toBe('mine')
    })

    it('its file that the owner put back is not taken away', async () => {
        await followAndLose()
        ours.write('Drums/kick.wav', 'kick')
        await library.finishPending()
        expect(ours.read('Drums/kick.wav')).toBe('kick')
        expect((await library.status()).scan).toMatchObject({unknown: ['Drums/kick.wav'], edited: []})
    })
})
