/** Every kind of operation, stopped at each step and then finished by a library opened anew. */
import fs from "node:fs"
import path from "node:path"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {choose, importOf, oldFolder} from "./import-lab"
import {carryOut, Contents, createLibraryLab, hashes, LibraryLab, listed, stoppingAt, stopped} from "./library-lab"
import {copyName, createTwin, deliver, edit, inHashOrder, journalOf, machineOf} from "./twin-lab"

let lab: LibraryLab
/** Another machine, in the tests that need one. */
let twin: LibraryLab | null
beforeEach(() => {
    lab = createLibraryLab()
    twin = null
})
afterEach(() => {
    lab.cleanUp()
    twin?.cleanUp()
})

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const MOVED = {'Kit/kick.wav': 'kick', 'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}

/** What is stopped: it is run on a library of its own. */
type Work = (library: SampleLibrary) => Promise<unknown>

interface Case {
    /** Brings the library to where the operation starts, and gives the operation. */
    readonly prepare: (library: SampleLibrary) => Promise<Operation | Work>
    readonly after: Contents
}

/** Makes the other machine, lets it change the library, and gives the merge of that. */
async function mergeOf(change: (other: LibraryLab) => Promise<unknown>): Promise<Work> {
    const other = createTwin(lab)
    twin = other
    await change(other)
    deliver(other, lab)
    return library => library.mergeFrom(journalOf(other), machineOf(other))
}

async function editAndMove(other: LibraryLab): Promise<void> {
    await edit(other, 'Drums/kick.wav', VERSIONS[1])
    await carryOut(await other.open(), move)
}

const move: Operation = {kind: 'move', from: 'Drums', to: 'Kit'}
const VERSIONS = inHashOrder('version one', 'version two')

const CASES: Record<string, Case> = {
    add: {
        prepare: async () => {
            lab.writeOutside('Hats/closed.wav', 'closed')
            lab.writeOutside('Hats/Open/open.wav', 'open')
            return {kind: 'add', sources: [path.join(lab.root, 'outside/Hats')], into: 'Drums'}
        },
        after: {...FILES, 'Drums/Hats/closed.wav': 'closed', 'Drums/Hats/Open/open.wav': 'open'},
    },
    import: {
        prepare: async () => {
            const old = oldFolder(lab, {'Old/kick.wav': 'kick', 'Drums/snare.wav': 'other', 'Hats/open.wav': 'open'})
            return importOf(old, ...choose('moved', 'Old'))
        },
        after: {
            'Old/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Drums/snare (other version).wav': 'other', 'Hats/open.wav': 'open',
            'Bass/sub.wav': 'sub',
        },
    },
    move: {prepare: async () => move, after: MOVED},
    delete: {prepare: async () => ({kind: 'delete', path: 'Drums'}), after: {'Bass/sub.wav': 'sub'}},
    record: {
        prepare: async () => {
            lab.write('Drums/kick.wav', 'kick 2')
            lab.write('Loops/new.wav', 'new')
            return {kind: 'record'}
        },
        after: {...FILES, 'Drums/kick.wav': 'kick 2', 'Loops/new.wav': 'new'},
    },
    'record an edited copy': {
        prepare: async library => {
            lab.write('Drums/kick.wav', 'kick 2')
            const {change} = await carryOut(library, {kind: 'record'})
            lab.write('Drums/kick.wav', 'mine')
            await carryOut(library, {kind: 'undo', change})
            return {kind: 'record'}
        },
        after: {...FILES, 'Drums/kick (edited copy).wav': 'mine'},
    },
    undo: {
        prepare: async library => ({kind: 'undo', change: (await carryOut(library, move)).change}),
        after: FILES,
    },
    redo: {
        prepare: async library => {
            const {change} = await carryOut(library, move)
            await carryOut(library, {kind: 'undo', change})
            return {kind: 'redo', change}
        },
        after: MOVED,
    },
    'merge, going on to what the other has': {
        prepare: () => mergeOf(editAndMove), after: {...MOVED, 'Kit/kick.wav': VERSIONS[1]},
    },
    'merge of two that both changed': {
        prepare: async () => {
            const work = await mergeOf(editAndMove)
            await edit(lab, 'Drums/kick.wav', VERSIONS[0])
            return work
        },
        after: {...MOVED, 'Kit/kick.wav': VERSIONS[0], [copyName('Kit/kick.wav', VERSIONS[1])]: VERSIONS[1]},
    },
    resolve: {
        prepare: async library => {
            const work = await mergeOf(editAndMove)
            await edit(lab, 'Drums/kick.wav', VERSIONS[0])
            await work(library)
            return {kind: 'resolve', path: 'Kit'}
        },
        after: {...MOVED, 'Kit/kick.wav': VERSIONS[0], [copyName('Kit/kick.wav', VERSIONS[1])]: VERSIONS[1]},
    },
}

const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
/** The steps before the change is recorded. */
const EARLY: readonly ApplyStep[] = ['stored', 'noted']

test.each(STEPS)('a failure at %s says whether the change is recorded', async step => {
    const library = await lab.init({'a.wav': 'one'})
    const {head} = await library.status()
    const failure: unknown = await carryOut(await lab.open(stoppingAt(step)), {kind: 'delete', path: 'a.wav'}).catch(e => e)
    const {head: headAfter} = await library.status()
    if (EARLY.includes(step)) {
        expect(failure).toEqual(new Error('stop'))
        expect(headAfter).toBe(head)
    } else {
        expect(failure).toMatchObject({code: 'RECORDED_NOT_APPLIED', change: headAfter, details: ['stop']})
        expect(headAfter).not.toBe(head)
    }
})

describe.each(Object.keys(CASES))('%s', name => {
    test.each(STEPS)('stopped at %s, reopening finishes or forgets the change', async step => {
        const {prepare, after} = CASES[name]
        const library = await lab.init(FILES)
        const prepared = await prepare(library)
        const work: Work = typeof prepared === 'function' ? prepared : each => carryOut(each, prepared)
        const before = lab.snapshot()
        const {head} = await library.status()
        const samples = await listed(library)

        const stopping = await lab.open(stoppingAt(step))
        await stopped(work(stopping))

        const again = await lab.open()
        const {head: headAfter, pending, waiting, scan: {edited}} = await again.status()
        const isForgotten = EARLY.includes(step)
        expect(headAfter === head).toBe(isForgotten)
        expect(pending).toBe(step === 'committed' || step === 'projected')
        const finished = await again.finishPending()
        // An edit that was kept before a forgotten change is told of again, though nothing was pending.
        const kept = isForgotten ? edited.map(file => file.path).filter(name => waiting.includes(name)) : []
        const toldAgain = kept.length === 0 ? null : {change: headAfter, affected: 0, skipped: [], kept, missing: []}
        if (pending) {
            expect(finished?.change).toBe(headAfter)
        } else {
            expect(finished).toEqual(toldAgain)
        }

        expect(lab.snapshot()).toEqual(isForgotten ? before : after)
        expect(await listed(again)).toEqual(isForgotten ? samples : hashes(after))
        const status = await again.status()
        expect(status.pending).toBe(false)
        if (!isForgotten) {
            expect(status.scan).toEqual({missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []})
            expect(finished?.kept ?? []).toEqual([])
        }
        expect(await again.finishPending()).toEqual(toldAgain)

        // Forgotten or finished, the library goes on working.
        if (isForgotten) {
            await work(again)
            expect(lab.snapshot()).toEqual(after)
        }
    })
})

test('the next plan finishes a pending change first', async () => {
    await lab.init(FILES)
    await stopped(carryOut(await lab.open(stoppingAt('committed')), move))
    expect(lab.snapshot()).toEqual(FILES)
    const library = await lab.open()
    const plan = await library.plan({kind: 'delete', path: 'Kit/kick.wav'})
    expect(lab.snapshot()).toEqual(MOVED)
    await library.apply(plan)
    expect(lab.snapshot()).toEqual({'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub'})
})

test('an edit made while a change is pending stays', async () => {
    await lab.init(FILES)
    await stopped(carryOut(await lab.open(stoppingAt('committed')), {kind: 'delete', path: 'Drums'}))
    lab.write('Drums/kick.wav', 'mine')
    const finished = await (await lab.open()).finishPending()
    expect(finished).toMatchObject({affected: 2, kept: ['Drums/kick.wav']})
    expect(lab.snapshot()).toEqual({'Drums/kick.wav': 'mine', 'Bass/sub.wav': 'sub'})
    expect(fs.existsSync(path.join(lab.data, 'folder-state'))).toBe(true)
})
