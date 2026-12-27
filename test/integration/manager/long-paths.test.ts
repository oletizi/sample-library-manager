/** Samples whose path is allowed in the library, but is too long for this disk with the folder that it is in. */
import fs from "node:fs"
import path from "node:path"
import {ApplyStep, openLibrary, SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {carryOut, createLibraryLab, depsWith, filesIn, hashes, LibraryLab, listed, refusal, stoppingAt, stopped} from "./library-lab"
import {CLEAN, createTwin, edit, expectBoth, journalOf, machineOf, pull} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FILES = {'kick.wav': 'kick', 'pad.wav': 'pad', 'Bass/sub.wav': 'sub'}
/** The longest path that the system takes, in bytes, without the end that it needs. */
const LONGEST = (process.platform === 'linux' ? 4096 : 1024) - 1
const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']

/** A library path of so many bytes, in folders whose names are short enough for any disk. */
function pathOf(bytes: number): string {
    const parts: string[] = []
    let left = bytes
    for (; left > 200; left -= 101) {
        parts.push('d'.repeat(100))
    }
    return [...parts, `${'k'.repeat(left - 4)}.wav`].join('/')
}

const LONG = pathOf(LONGEST)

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

/** The sample is in the library under the long path, and its file is where it was. */
async function expectWaiting(at: SampleLibrary, lab: LibraryLab): Promise<void> {
    expect(await at.status()).toMatchObject({pending: false, waiting: [LONG], tooLong: [LONG], scan: CLEAN})
    expect(lab.snapshot()).toEqual(FILES)
    expect(await listed(at)).toEqual(hashes({[LONG]: 'kick', 'pad.wav': 'pad', 'Bass/sub.wav': 'sub'}))
}

/** What gets the owner out of it, and the files afterwards. */
const WAYS_OUT: Record<string, {out: (change: string) => Operation; after: Record<string, string>}> = {
    undo: {out: change => ({kind: 'undo', change}), after: FILES},
    mv: {out: () => ({kind: 'move', from: LONG, to: 'Drums/kick.wav'}),
        after: {'Drums/kick.wav': 'kick', 'pad.wav': 'pad', 'Bass/sub.wav': 'sub'}},
    rm: {out: () => ({kind: 'delete', path: LONG}), after: {'pad.wav': 'pad', 'Bass/sub.wav': 'sub'}},
}

describe.each(Object.keys(WAYS_OUT))('a sample moved to such a path waits on both machines, until %s', way => {
    it('and nothing else waits with it', async () => {
        const {change, kept} = await carryOut(other, {kind: 'move', from: 'kick.wav', to: LONG})
        expect(kept).toEqual([LONG])
        await expectWaiting(other, theirs)
        expect(await pull(ours, theirs)).toMatchObject({merged: 'forwarded', kept: [LONG]})
        await expectWaiting(library, ours)
        expect(await library.check()).toMatchObject({ok: true, tooLong: [LONG]})

        // Everything else goes on, on both.
        await carryOut(library, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
        await edit(ours, 'Bass/sub.wav', 'sub 2')
        await carryOut(library, {kind: 'move', from: 'Pads/pad.wav', to: 'pad.wav'})
        await edit(ours, 'Bass/sub.wav', 'sub')
        await pull(theirs, ours)
        await expectWaiting(other, theirs)

        const {out, after} = WAYS_OUT[way]
        expect(await carryOut(library, out(change))).toMatchObject({kept: [], missing: []})
        await pull(theirs, ours)
        await expectBoth([ours, theirs], after)
    })
})

it('an edit of the file that stayed is recorded for its sample', async () => {
    await carryOut(library, {kind: 'move', from: 'kick.wav', to: LONG})
    ours.write('kick.wav', 'kick 2')
    await carryOut(library, {kind: 'record'})
    expect(await listed(library)).toEqual(hashes({[LONG]: 'kick 2', 'pad.wav': 'pad', 'Bass/sub.wav': 'sub'}))
    await carryOut(library, {kind: 'move', from: LONG, to: 'kick.wav'})
    expect(ours.snapshot()).toEqual({...FILES, 'kick.wav': 'kick 2'})
})

it('a new sample with such a path waits, and its folders are not made', async () => {
    const source = theirs.writeOutside(path.basename(LONG), 'new')
    await carryOut(other, {kind: 'add', sources: [source], into: path.posix.dirname(LONG)})
    await carryOut(library, {kind: 'delete', path: 'pad.wav'})
    expect(await pull(ours, theirs)).toMatchObject({merged: 'merged', kept: [LONG]})
    expect(await library.status()).toMatchObject({waiting: [LONG], tooLong: [LONG], scan: CLEAN})
    expect(fs.readdirSync(ours.folder).sort()).toEqual(['Bass', 'kick.wav'])
    await carryOut(library, {kind: 'move', from: LONG, to: 'new.wav'})
    expect(ours.snapshot()).toEqual({'kick.wav': 'kick', 'Bass/sub.wav': 'sub', 'new.wav': 'new'})
})

it('a path that one machine can hold and the other cannot is used by the one', async () => {
    const name = pathOf(LONGEST - Buffer.byteLength(theirs.folder) - 1)
    const deep = path.join(ours.root, 'A longer way', 'Samples')
    fs.mkdirSync(path.dirname(deep))
    fs.renameSync(ours.folder, deep)
    fs.renameSync(ours.data, `${deep}.library-data`)
    expect(await carryOut(other, {kind: 'move', from: 'kick.wav', to: name})).toMatchObject({kept: []})
    expect(theirs.read(name)).toBe('kick')

    const here = await openLibrary(deep, depsWith())
    expect(await here.mergeFrom(journalOf(theirs), machineOf(theirs))).toMatchObject({kept: [name]})
    expect(await here.status()).toMatchObject({waiting: [name], tooLong: [name], scan: CLEAN})
    expect(filesIn(deep)).toEqual(FILES)
    // Back where it was, the folder can take it.
    fs.renameSync(deep, ours.folder)
    fs.renameSync(`${deep}.library-data`, ours.data)
    expect(await library.status()).toMatchObject({waiting: [name], tooLong: []})
    await carryOut(library, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
    expect(ours.read(name)).toBe('kick')
    expect(await library.status()).toMatchObject({waiting: [], scan: CLEAN})
})

it('files that are out of reach since the library folder was moved are left alone, and are there again afterwards', async () => {
    const name = pathOf(LONGEST - Buffer.byteLength(ours.folder) - 1)
    await carryOut(library, {kind: 'move', from: 'kick.wav', to: name})
    ours.write(name, 'own')
    const deep = path.join(ours.root, 'A longer way', 'Samples')
    fs.mkdirSync(path.dirname(deep))
    fs.renameSync(ours.folder, deep)
    fs.renameSync(ours.data, `${deep}.library-data`)

    const there = await openLibrary(deep, depsWith())
    expect((await there.status()).scan).toMatchObject({missing: [], edited: [], unreadable: [{path: name, kind: 'file', isTooLong: true}]})
    expect(await refusal(there.plan({kind: 'delete', path: name}))).toMatchObject({
        code: 'UNREADABLE_FILE', details: [name], message: expect.stringContaining('too long for this disk'),
    })
    await carryOut(there, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
    fs.renameSync(deep, ours.folder)
    fs.renameSync(`${deep}.library-data`, ours.data)
    expect(ours.read(name)).toBe('own')
    expect((await library.status()).scan).toMatchObject({missing: [], edited: [{path: name}], unreadable: []})
})

describe('a merge that brings such a path and is stopped', () => {
    beforeEach(async () => {
        await carryOut(other, {kind: 'move', from: 'kick.wav', to: LONG})
        await carryOut(other, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
        await edit(theirs, 'Bass/sub.wav', 'sub 2')
        await edit(ours, 'Bass/sub.wav', 'sub 3')
        ours.write('Bass/sub.wav', 'own')
    })

    async function expectFinished(): Promise<void> {
        expect(await library.status()).toMatchObject({pending: false, waiting: [LONG], tooLong: [LONG], scan: {unknown: [], missing: []}})
        expect(ours.snapshot()).toMatchObject({'kick.wav': 'kick', 'Pads/pad.wav': 'pad'})
        expect(Object.values(ours.snapshot())).toContain('own')
        await carryOut(library, {kind: 'move', from: LONG, to: 'kick.wav'})
        expect((await library.status()).waiting).toEqual([])
    }

    it.each(STEPS)('at step %s, is finished by the next command', async step => {
        await stopped(pull(ours, theirs, stoppingAt(step)))
        await library.status()
        await pull(ours, theirs)
        await expectFinished()
    })

    it('by a kill at any file operation, is finished by the next command', async () => {
        for (let left = 1; ; left += 3) {
            const twin = createTwin(ours, 'third')
            try {
                const dying = await twin.open()
                const isKilled = await runAndKill({left, afterwards: left % 2 === 0, only: []}, () => pull(twin, theirs))
                await dying.status()
                await pull(twin, theirs)
                expect(await dying.status()).toMatchObject({pending: false, waiting: [LONG], tooLong: [LONG]})
                expect(twin.snapshot()).toMatchObject({'kick.wav': 'kick', 'Pads/pad.wav': 'pad'})
                expect(Object.values(twin.snapshot())).toContain('own')
                if (!isKilled) {
                    expect(left).toBeGreaterThan(10)
                    return
                }
            } finally {
                twin.cleanUp()
            }
        }
    }, 120000)
})
