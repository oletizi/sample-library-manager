/** What status says while the folder has only partly followed a merge, and of a file that cannot be read. */
import fs from "node:fs"
import path from "node:path"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {runAndKill, runAndWatch} from "./kill-switch"
import {carryOut, createLibraryLab, filesIn, LibraryLab, stoppingAt, stopped} from "./library-lab"
import {isRoot} from "./locks"
import {createRandom} from "./random"
import {hashOf} from "./sample-folder"
import {CLEAN, createTwin, edit, pull, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Bass/low.wav': 'low', 'pad.wav': 'pad',
    'old.wav': 'old'}
const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
const SEEDS = Array.from({length: 20}, (_, index) => index + 1)

/** Our machine before the merge, the same when the merge is recorded but the folder has not followed, and the other one. */
let before: LibraryLab
let committed: LibraryLab
let theirs: LibraryLab
/** A copy of one of ours, for each test. */
let ours: LibraryLab
let library: SampleLibrary

beforeAll(async () => {
    before = createLibraryLab()
    const first = await before.init(FILES)
    theirs = createTwin(before)
    const other = await theirs.open()
    // Both have changes, so that this is a true merge: files are moved, swapped, replaced, added and removed.
    await carryOut(first, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
    await edit(theirs, 'Drums/kick.wav', 'kick 2')
    await carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})
    await carryOut(other, {kind: 'move', from: 'Bass/sub.wav', to: 'between.wav'})
    await carryOut(other, {kind: 'move', from: 'Bass/low.wav', to: 'Bass/sub.wav'})
    await carryOut(other, {kind: 'move', from: 'between.wav', to: 'Bass/low.wav'})
    await edit(theirs, 'Bass/low.wav', 'sub 2')
    await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Drums'})
    await carryOut(other, {kind: 'delete', path: 'old.wav'})
    committed = createTwin(before)
    await stopped(pull(committed, theirs, stoppingAt('committed')))
})
afterAll(() => [before, committed, theirs].forEach(lab => lab.cleanUp()))
afterEach(() => ours.cleanUp())

async function begin(lab: LibraryLab): Promise<void> {
    ours = createTwin(lab)
    library = await ours.open()
}

const AFTER = {'Kit/kick.wav': 'kick 2', 'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'low', 'Bass/low.wav': 'sub 2',
    'Pads/pad.wav': 'pad', 'Drums/hat.wav': 'hat'}

/** What status says, which must write nothing. */
async function look(): Promise<Awaited<ReturnType<SampleLibrary['status']>>> {
    const everything = () => ({data: filesIn(ours.data), folder: ours.snapshot()})
    const untouched = everything()
    const status = await library.status()
    expect(everything()).toEqual(untouched)
    return status
}

/** The first and the last file operation to be killed at. */
interface Range {
    readonly first: number
    readonly last: number
}

/**
 * Finds the operations of finishing the merge that come after the first file has moved, and before the state is saved.
 * They are counted on a copy, since each system copies files in steps of its own.
 */
async function findRange(prepare: () => void = () => undefined): Promise<Range> {
    await begin(committed)
    try {
        prepare()
        const readState = (): string => fs.readFileSync(stateOf(ours), 'utf8')
        const [untouched, state] = [JSON.stringify(ours.snapshot()), readState()]
        const [moved, saved]: [number[], number[]] = [[], []]
        await runAndWatch(() => library.finishPending(), done => {
            if (moved.length === 0 && JSON.stringify(ours.snapshot()) !== untouched) {
                moved.push(done)
            }
            if (saved.length === 0 && readState() !== state) {
                saved.push(done)
            }
        })
        const range = {first: moved[0] + 1, last: saved[0] - 1}
        // Enough for the seeds to come at many different moments.
        expect(range.last - range.first).toBeGreaterThan(15)
        return range
    } finally {
        ours.cleanUp()
    }
}

/** Kills the folder update at an operation that the seed gives, when the folder has followed partly. */
async function killInFolder(seed: number, {first, last}: Range): Promise<void> {
    const random = createRandom(seed)
    const untouched = ours.snapshot()
    expect(await runAndKill({left: first + random.below(last - first + 1), afterwards: random.chance(0.5), only: []},
        () => library.finishPending())).toBe(true)
    expect(ours.snapshot()).not.toEqual(untouched)
    expect(await library.status()).toMatchObject({pending: true})
}

describe('status in a killed merge lists no file of the tool as edited, new or missing', () => {
    let range: Range
    beforeAll(async () => {
        range = await findRange()
    })

    it.each(STEPS)('stopped at %s', async step => {
        await begin(before)
        await stopped(pull(ours, theirs, stoppingAt(step)))
        const {pending, scan} = await look()
        expect(scan).toEqual(CLEAN)
        expect(pending).toBe(step === 'committed' || step === 'projected')
        await pull(ours, theirs)
        expect(ours.snapshot()).toEqual(AFTER)
        expect(await look()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
    })

    it.each(SEEDS)('killed in the folder update, seed %i', async seed => {
        await begin(committed)
        await killInFolder(seed, range)
        expect((await look()).scan).toEqual(CLEAN)
        await library.finishPending()
        expect(ours.snapshot()).toEqual(AFTER)
        expect(await look()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
    })
})

describe('status in a killed merge still lists a real edit, under the sample that it belongs to', () => {
    let ids: Map<string, string>
    let range: Range
    beforeAll(async () => {
        const records = await (await before.open()).list()
        ids = new Map(records.map(record => [record.path, record.id]))
        range = await findRange(writeEdits)
    })

    function writeEdits(): void {
        ours.write('Drums/snare.wav', 'mine')
        ours.write('Bass/sub.wav', 'mine too')
    }

    /** An edit that is on its way is in no list, but its sample waits. */
    async function expectEdits(): Promise<void> {
        const files = ours.snapshot()
        const at = (content: string) => Object.keys(files).find(name => files[name] === content)
        const wanted = [
            {file: at('mine'), base: {id: ids.get('Drums/snare.wav'), hash: hashOf('snare')}, place: 'Kit/snare.wav'},
            {file: at('mine too'), base: {id: ids.get('Bass/sub.wav'), hash: hashOf('sub')}, place: 'Bass/low.wav'},
        ]
        const {scan, waiting, pending} = await look()
        expect({...scan, edited: []}).toEqual(CLEAN)
        const told = scan.edited.map(({path: name, base: {id, hash}}) => ({file: name, base: {id, hash}}))
        const inFolder = wanted.filter(({file}) => file !== undefined).map(({file, base}) => ({file, base}))
        expect(told).toHaveLength(inFolder.length)
        expect(told).toEqual(expect.arrayContaining(inFolder))
        for (const {file, place} of wanted) {
            expect(file !== undefined || (pending && waiting.includes(place))).toBe(true)
        }
    }

    it.each(STEPS)('stopped at %s', async step => {
        await begin(before)
        writeEdits()
        await stopped(pull(ours, theirs, stoppingAt(step)))
        await expectEdits()
    })

    it.each(SEEDS)('killed in the folder update, seed %i', async seed => {
        await begin(committed)
        writeEdits()
        await killInFolder(seed, range)
        await expectEdits()
        await library.finishPending()
        expect(ours.snapshot()).toEqual({...AFTER, 'Kit/snare.wav': 'mine', 'Bass/low.wav': 'mine too'})
        await expectEdits()
    })

    it('that was made after the kill, to a file that the merge had put in place', async () => {
        await begin(before)
        await stopped(pull(ours, theirs, stoppingAt('projected')))
        ours.write('Kit/kick.wav', 'later')
        const base = {id: ids.get('Drums/kick.wav'), hash: hashOf('kick 2')}
        expect((await look()).scan.edited).toContainEqual({path: 'Kit/kick.wav', base: expect.objectContaining(base)})
        await library.finishPending()
        expect(ours.read('Kit/kick.wav')).toBe('later')
        expect((await look()).scan.edited).toContainEqual({path: 'Kit/kick.wav', base: expect.objectContaining(base)})
    })
})

// Root can read everything.
const unlessRoot = isRoot ? it.skip : it

unlessRoot('status lists an unreadable file whose size and date are unchanged', async () => {
    await begin(before)
    const file = path.join(ours.folder, 'Drums/kick.wav')
    ours.editSecretly('Drums/kick.wav', 'mine')
    fs.chmodSync(file, 0o000)
    const {scan} = await library.status()
    expect(scan).toMatchObject({missing: [], edited: [], unknown: [],
        unreadable: [{path: 'Drums/kick.wav', kind: 'file', isTooLong: false}], unjudged: [{path: 'Drums/kick.wav'}]})
    fs.chmodSync(file, 0o644)
    expect((await look()).scan.unreadable).toEqual([])
    expect(ours.read('Drums/kick.wav')).toBe('mine')
})
