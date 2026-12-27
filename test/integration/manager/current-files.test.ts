/** Which files are read to find out whether they hold what their samples have now, and what one that cannot be read does. */
import fs from "node:fs"
import path from "node:path"
import {withCurrentFiles} from "@/manager/current-files"
import {loadState} from "@/manager/folder-state"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation, SampleRecord} from "@/manager/types"
import {carryOut, createLibraryLab, LibraryLab} from "./library-lab"
import {isRoot} from "./locks"
import {createTwin, edit, mergeOnly, pull, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const KICK = 'kick.wav'
const WAITING = ['w1.wav', 'w2.wav', 'w3.wav']
const FILES = {'pad.wav': 'pad', 'Bass/sub.wav': 'sub', ...Object.fromEntries(WAITING.map(name => [name, 'old'])), [KICK]: 'one'}
const MOVE: Operation = {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'}
// Root can read everything.
const notRoot = isRoot ? it.skip : it

let ours: LibraryLab
let theirs: LibraryLab
let library: SampleLibrary

beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
    library = await ours.open()
})
afterEach(() => {
    jest.restoreAllMocks()
    ours.cleanUp()
    theirs.cleanUp()
})

const lock = (): void => fs.chmodSync(path.join(ours.folder, KICK), 0o000)
const unlock = (): void => fs.chmodSync(path.join(ours.folder, KICK), 0o644)

async function records(): Promise<ReadonlyMap<string, SampleRecord>> {
    return new Map((await library.list()).map(record => [record.id, record]))
}

/** The files of the sample folder that the work reads. */
async function readBy(work: () => Promise<unknown>): Promise<string[]> {
    const spy = jest.spyOn(fs, 'createReadStream')
    await work()
    const names = spy.mock.calls.map(([file]) => path.relative(ours.folder, String(file))).filter(name => !name.startsWith('..'))
    spy.mockRestore()
    return names.sort()
}

notRoot('a file that cannot be read, and is as it was written, stops nothing', async () => {
    await edit(theirs, KICK, 'two')
    lock()
    expect(await pull(ours, theirs)).toMatchObject({merged: 'forwarded', kept: [KICK]})
    const waiting = {pending: false, waiting: [KICK], scan: {edited: [], missing: [], unknown: []}}
    expect(await library.status()).toMatchObject(waiting)
    expect(await carryOut(library, MOVE)).toMatchObject({kept: [KICK]})
    await edit(theirs, 'Bass/sub.wav', 'a lower sub')
    expect(await pull(ours, theirs)).toMatchObject({kept: [KICK]})
    expect(await library.status()).toMatchObject(waiting)
    unlock()
    await carryOut(library, {kind: 'move', from: 'Pads/pad.wav', to: 'pad.wav'})
    expect(ours.snapshot()).toEqual({...FILES, [KICK]: 'two', 'Bass/sub.wav': 'a lower sub'})
})

describe('an edited file that cannot be read, though it has the size of the new version', () => {
    beforeEach(async () => {
        await edit(theirs, KICK, 'two')
        ours.write(KICK, 'own')
        await pull(ours, theirs)
    })

    notRoot('is not taken for the new version', async () => {
        const state = await loadState(stateOf(ours))
        if (state === null) {
            throw new Error('There is no state')
        }
        lock()
        expect(await withCurrentFiles(ours.folder, state, await records())).toBe(state)
        // Even if it is.
        unlock()
        ours.write(KICK, 'two')
        lock()
        expect(await withCurrentFiles(ours.folder, state, await records())).toBe(state)
        unlock()
        expect(await withCurrentFiles(ours.folder, state, await records())).not.toBe(state)
    })

    notRoot('does not keep a merge from being recorded, and is kept', async () => {
        lock()
        await edit(theirs, 'Bass/sub.wav', 'a lower sub')
        expect(await pull(ours, theirs)).toMatchObject({merged: 'forwarded', kept: [KICK]})
        expect(await library.status()).toMatchObject({pending: false, waiting: [KICK], scan: {edited: [], unreadable: [{path: KICK}]}})
        unlock()
        expect((await library.status()).scan).toMatchObject({edited: [{path: KICK}], unreadable: []})
        expect(ours.snapshot()).toEqual({...FILES, [KICK]: 'own', 'Bass/sub.wav': 'a lower sub'})
    })

    it('any other error is passed on', async () => {
        const state = await loadState(stateOf(ours))
        if (state === null) {
            throw new Error('There is no state')
        }
        const known = await records()
        jest.spyOn(fs, 'createReadStream').mockImplementation(() => {
            throw Object.assign(new Error('too many open files'), {code: 'EMFILE'})
        })
        await expect(withCurrentFiles(ours.folder, state, known)).rejects.toMatchObject({code: 'EMFILE'})
    })
})

it('files that wait for other audio and are as they were written are not read', async () => {
    for (const name of WAITING) {
        await edit(theirs, name, 'new')
    }
    // Without its audio.
    expect((await mergeOnly(ours, theirs)).missing.slice().sort()).toEqual(WAITING)
    expect((await library.status()).waiting).toEqual(WAITING)
    expect(await readBy(() => library.status())).toEqual([])
    expect(await readBy(() => library.plan(MOVE))).toEqual([])
    const plan = await library.plan(MOVE)
    expect(await readBy(() => library.apply(plan))).toEqual([])
    // It would tell if they were.
    ours.write(WAITING[0], 'own')
    expect(await readBy(() => library.status())).toContain(WAITING[0])
})
