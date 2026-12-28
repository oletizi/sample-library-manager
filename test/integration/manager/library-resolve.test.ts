/** Settling conflicts in a library, and what the other machine makes of it. */
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {Conflict, Operation} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {carryOut, Contents, createLibraryLab, LibraryLab, listed, refusal, stoppingAt, stopped} from "./library-lab"
import {hashOf} from "./sample-folder"
import {copyName, createTwin, deliver, edit, expectBoth, inHashOrder, mergeOnly, pull} from "./twin-lab"

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const KICK = 'Drums/kick.wav'
const FILES = {[KICK]: 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const [FIRST, SECOND] = inHashOrder('version one', 'version two')
const COPY = copyName(KICK, SECOND)
const CONFLICTED: Contents = {...FILES, [KICK]: FIRST, [COPY]: SECOND}
const TWICE: Conflict = {kind: 'edited-twice', path: KICK, copies: [COPY]}

let ours: LibraryLab
let theirs: LibraryLab
let library: SampleLibrary
let other: SampleLibrary

/** Both machines have edited one sample, and only ours has merged that. */
beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
    library = await ours.open()
    other = await theirs.open()
    await edit(ours, KICK, FIRST)
    await edit(theirs, KICK, SECOND)
})
afterEach(() => {
    ours.cleanUp()
    theirs.cleanUp()
})

async function exchange(): Promise<void> {
    await pull(ours, theirs)
    await pull(theirs, ours)
}

const resolve = (path: string): Operation => ({kind: 'resolve', path})
const conflictsOf = async (each: SampleLibrary): Promise<readonly Conflict[]> => (await each.status()).conflicts

/** Neither machine lists a conflict, and both have these files. */
async function expectSettled(files: Contents): Promise<void> {
    await expectBoth([ours, theirs], files)
    expect([await conflictsOf(library), await conflictsOf(other)]).toEqual([[], []])
}

describe('status', () => {
    it('tells the conflicts of a merge that was stopped midway, and writes nothing', async () => {
        deliver(theirs, ours)
        await stopped(mergeOnly(ours, theirs, stoppingAt('committed')))
        const files = ours.snapshot()
        expect(await library.status()).toMatchObject({pending: true, conflicts: [TWICE]})
        expect(ours.snapshot()).toEqual(files)
        expect(ours.has(COPY)).toBe(false)
        await library.finishPending()
        expect(await library.status()).toMatchObject({pending: false, conflicts: [TWICE]})
    })
})

describe('resolve', () => {
    it('alters no sample and no file, and reaches the other machine', async () => {
        await exchange()
        const plan = await library.plan(resolve(COPY))
        expect(plan).toMatchObject({deltas: [], ingests: [], settles: [TWICE], needsConfirmation: false})
        const result = await library.apply(plan)
        expect(result).toMatchObject({affected: 0, skipped: [], kept: [], missing: []})
        const {change, deltas} = await library.show(result.change)
        expect(change).toMatchObject({kind: 'resolve', path: COPY, settled: [TWICE]})
        expect(deltas).toEqual([])
        expect(await conflictsOf(other)).toEqual([TWICE])
        expect(await pull(theirs, ours)).toMatchObject({change: result.change, affected: 0, merged: 'forwarded'})
        await expectSettled(CONFLICTED)
    })

    it('stays settled when both machines settle the same conflict at once', async () => {
        await exchange()
        await carryOut(library, resolve(''))
        await carryOut(other, resolve(KICK))
        await exchange()
        await expectSettled(CONFLICTED)
        expect((await refusal(library.plan(resolve('')))).code).toBe('NOTHING_TO_DO')
    })

    test.each([['the sample', KICK], ['the copy', COPY]])('loses nothing if the other machine meanwhile edits %s', async (_, name) => {
        await exchange()
        await carryOut(library, resolve(''))
        await edit(theirs, name, 'version three')
        await exchange()
        const [first, second] = inHashOrder(CONFLICTED[name], 'version three')
        const beside = copyName(name, second)
        const files = {...CONFLICTED, [name]: first, [beside]: second}
        await expectBoth([ours, theirs], files)
        const again: Conflict = {kind: 'edited-twice', path: name, copies: [beside]}
        expect([await conflictsOf(library), await conflictsOf(other)]).toEqual([[again], [again]])
        await carryOut(other, resolve(''))
        await pull(ours, theirs)
        await expectSettled(files)
    })

    it('fits with the other machine if that meanwhile moves the sample', async () => {
        await exchange()
        await carryOut(library, resolve(''))
        await carryOut(other, {kind: 'move', from: KICK, to: 'kick.wav'})
        await exchange()
        const {[KICK]: kick, ...others} = CONFLICTED
        await expectSettled({...others, 'kick.wav': kick})
    })

    it('keeps the sample if the other machine meanwhile deletes it, and tells that', async () => {
        await exchange()
        await carryOut(library, resolve(''))
        await carryOut(other, {kind: 'delete', path: KICK})
        await exchange()
        await expectBoth([ours, theirs], CONFLICTED)
        const kept: Conflict = {kind: 'edited-and-deleted', path: KICK}
        expect([await conflictsOf(library), await conflictsOf(other)]).toEqual([[kept], [kept]])
    })

    it('refuses a plan that does not tell what it would settle', async () => {
        await exchange()
        const plan = await library.plan(resolve(KICK))
        const {head} = await library.status()
        const told: Conflict = {kind: 'same-sample', path: KICK}
        for (const wrong of [
            {...plan, meta: {...plan.meta, settled: [told]}}, {...plan, settles: [told]}, {...plan, settles: []},
        ]) {
            await expect(library.apply(wrong)).rejects.toMatchObject({code: 'STALE_PLAN'})
        }
        expect(await library.status()).toMatchObject({head, conflicts: [TWICE], pending: false})
    })

    it('leaves an edit that is not recorded alone', async () => {
        await exchange()
        ours.write(COPY, 'mine')
        await carryOut(library, resolve(''))
        expect(ours.read(COPY)).toBe('mine')
        await carryOut(library, {kind: 'record'})
        await pull(theirs, ours)
        await expectSettled({...CONFLICTED, [COPY]: 'mine'})
    })

    const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
    test.each(STEPS)('stopped at %s, it is settled wholly or not at all', async step => {
        await exchange()
        await stopped(carryOut(await ours.open(stoppingAt(step)), resolve('')))
        const isRecorded = step !== 'stored' && step !== 'noted'
        expect(await conflictsOf(library)).toEqual(isRecorded ? [] : [TWICE])
        if (!isRecorded) {
            await carryOut(library, resolve(''))
        }
        await library.finishPending()
        expect((await library.log()).filter(({kind}) => kind === 'resolve')).toHaveLength(1)
        await pull(theirs, ours)
        await expectSettled(CONFLICTED)
    })

    it('killed at any file operation, it is settled wholly or not at all', async () => {
        await exchange()
        let attempts = 0
        for (let left = 1, isKilled = true; isKilled; left++, attempts++) {
            const dying = await ours.open()
            isKilled = await runAndKill({left, afterwards: left % 2 === 0, only: []}, async () => {
                if ((await conflictsOf(dying)).length > 0) {
                    await carryOut(dying, resolve(''))
                } else {
                    await dying.finishPending()
                }
            })
            expect([[], [TWICE]]).toContainEqual(await conflictsOf(library))
            expect(ours.snapshot()).toEqual(CONFLICTED)
        }
        expect(attempts).toBeGreaterThan(3)
        await library.finishPending()
        expect((await library.log()).filter(({kind}) => kind === 'resolve')).toHaveLength(1)
        await pull(theirs, ours)
        await expectSettled(CONFLICTED)
        // One of many rounds, so it takes long on a busy computer.
    }, 120_000)
})

describe('log by path', () => {
    const idsAt = async (path: string): Promise<string[]> => (await library.log({path})).map(({id}) => id)

    it('of a conflict copy shows the changes of the sample it is a copy of', async () => {
        // Where the sample was does not matter, as it need not have been in this folder.
        await carryOut(library, {kind: 'move', from: KICK, to: 'Kit/kick.wav'})
        await exchange()
        const copy = copyName('Kit/kick.wav', SECOND)
        expect((await listed(library))[copy]).toBe(hashOf(SECOND))
        const found = await idsAt(copy)
        // The move, both edits, and the start of the library, which added every sample.
        expect((await library.log()).filter(({id}) => found.includes(id)).map(({kind}) => kind).sort())
            .toEqual(['edit', 'edit', 'init', 'move'])
        expect(await idsAt(copy.toUpperCase())).toEqual(found)
        expect(await idsAt('Bass/none.wav')).toEqual([])
    })

    it('shows a resolve at the paths of what it settled, and nowhere else', async () => {
        await exchange()
        const {change} = await carryOut(library, resolve(''))
        for (const path of [KICK, COPY, 'Drums']) {
            expect((await idsAt(path))[0]).toBe(change)
        }
        expect(await idsAt('Bass')).not.toContain(change)
    })
})
