/** Files and folders that cannot be read: nobody can tell what they hold, so they are protected, and all else goes on. */
import fs from "node:fs"
import path from "node:path"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, refusal, stoppingAt, stopped} from "./library-lab"
import {isRoot} from "./locks"
import {createTwin, edit, pull, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'pad.wav': 'pad'}
const KICK = 'Drums/kick.wav'
const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected']
const MOVE: Operation = {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'}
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
    jest.restoreAllMocks()
    unlock()
    ours.cleanUp()
    theirs.cleanUp()
})

const locked = new Map<string, number>()
function lock(name: string, mode = 0o000): void {
    const file = path.join(ours.folder, name)
    locked.set(file, fs.statSync(file).mode)
    fs.chmodSync(file, mode)
}
function unlock(): void {
    [...locked].reverse().forEach(([file, mode]) => fs.chmodSync(file, mode))
    locked.clear()
}

/** The ways in which an edit of the kick cannot be read, with what is listed for it. */
const HIDDEN: Record<string, {hide: () => void; told: {readonly path: string; readonly kind: string; readonly isTooLong: boolean}}> = {
    'an edited file': {hide: () => lock(KICK), told: {path: KICK, kind: 'file', isTooLong: false}},
    'a folder with an edited file': {hide: () => lock('Drums'), told: {path: 'Drums', kind: 'folder', isTooLong: false}},
    'a folder whose names alone can be read': {hide: () => lock('Drums', 0o444), told: {path: KICK, kind: 'file', isTooLong: false}},
    'the whole library folder': {hide: () => lock('.'), told: {path: '.', kind: 'folder', isTooLong: false}},
}
const PARTS = Object.keys(HIDDEN).slice(0, 3)

// Root can read everything.
const onlyOwner = isRoot ? describe.skip : describe

onlyOwner('one machine', () => {
    describe.each(Object.keys(HIDDEN))('%s', name => {
        beforeEach(() => {
            ours.write(KICK, 'own')
            HIDDEN[name].hide()
        })

        it('is listed by status, and by nothing else', async () => {
            const {scan, waiting, pending} = await library.status()
            expect(scan.unreadable).toContainEqual(HIDDEN[name].told)
            expect(scan).toMatchObject({missing: [], edited: [], unknown: [], unsupported: []})
            expect({waiting, pending}).toEqual({waiting: [], pending: false})
            expect(await library.check()).toMatchObject({ok: false, edited: [], absent: []})
        })

        it('keeps its sample from being deleted or replaced, and from being recorded when it is named', async () => {
            const {head} = await library.status()
            for (const operation of [{kind: 'delete', path: KICK}, {kind: 'delete', path: 'Drums'}, {kind: 'record', paths: [KICK]}] as const) {
                const refused = await refusal(library.plan(operation))
                expect(refused).toMatchObject({code: 'UNREADABLE_FILE'})
                expect(refused.message).toContain('Make it readable')
                expect(refused.details.every(detail => [KICK, 'Drums/snare.wav', 'Drums', '.'].includes(detail))).toBe(true)
            }
            expect((await library.status()).head).toBe(head)
            unlock()
            await carryOut(library, RECORD)
            expect(await listed(library)).toEqual(hashes({...FILES, [KICK]: 'own'}))
        })
    })

    describe.each(PARTS)('%s', name => {
        beforeEach(() => {
            ours.write(KICK, 'own')
            HIDDEN[name].hide()
        })

        it('does not hold up a change that does not need it', async () => {
            await carryOut(library, MOVE)
            await edit(ours, 'Bass/sub.wav', 'sub 2')
            ours.write('new.wav', 'new')
            const {affected, skipped} = await carryOut(library, RECORD)
            expect(affected).toBe(1)
            expect(skipped).toContainEqual({path: HIDDEN[name].told.path, reason: 'unreadable'})
            const {'pad.wav': pad, ...rest} = FILES
            expect(await listed(library))
                .toEqual(hashes({...rest, 'Bass/sub.wav': 'sub 2', 'new.wav': 'new', 'Pads/pad.wav': pad}))
            unlock()
            expect(ours.read(KICK)).toBe('own')
            expect((await library.status()).scan).toMatchObject({edited: [{path: KICK}], missing: [], unknown: [], unreadable: []})
        })

        it('stays where it is when its sample is moved, and follows once it can be read', async () => {
            const {kept} = await carryOut(library, {kind: 'move', from: KICK, to: 'Kits/kick.wav'})
            expect(kept).toEqual(['Kits/kick.wav'])
            expect((await library.status()).waiting).toEqual(['Kits/kick.wav'])
            expect(ours.has('Kits/kick.wav')).toBe(false)
            unlock()
            expect(ours.read(KICK)).toBe('own')
            await carryOut(library, MOVE)
            expect(ours.snapshot()).toEqual({'Kits/kick.wav': 'own', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Pads/pad.wav': 'pad'})
            await carryOut(library, RECORD)
            expect(await listed(library)).toEqual(hashes(ours.snapshot()))
        })
    })

    it('an undo that would replace an unread edit is refused', async () => {
        const change = await edit(ours, KICK, 'kick 2')
        ours.write(KICK, 'own')
        lock(KICK)
        expect(await refusal(library.plan({kind: 'undo', change}))).toMatchObject({code: 'UNREADABLE_FILE', details: [KICK]})
    })

    it('nothing is put into a folder of which nobody can tell what is in it', async () => {
        const {change} = await carryOut(library, {kind: 'move', from: 'Drums/snare.wav', to: 'snare.wav'})
        lock('Drums')
        for (const to of ['Drums/pad.wav', 'Drums']) {
            expect(await refusal(library.plan({kind: 'move', from: 'pad.wav', to}))).toMatchObject({code: expect.stringMatching(/UNREADABLE_FILE|PATH_TAKEN/)})
        }
        expect(await refusal(library.plan({kind: 'move', from: 'pad.wav', to: 'Drums/pad.wav'})))
            .toMatchObject({code: 'UNREADABLE_FILE', details: ['Drums']})
        expect(await refusal(library.plan({kind: 'add', sources: [ours.writeOutside('x.wav', 'x')], into: 'Drums'})))
            .toMatchObject({code: 'UNREADABLE_FILE', details: ['Drums']})
        expect((await library.plan({kind: 'undo', change})).skipped).toEqual([{path: 'snare.wav', reason: 'unreadable'}])
    })

    it('a new file that cannot be read is left out, or refused by its name, and all else is recorded', async () => {
        ours.write('Bass/new.wav', 'new')
        ours.write('Bass/other.wav', 'other')
        lock('Bass/new.wav')
        const {scan} = await library.status()
        expect(scan).toMatchObject({unknown: ['Bass/other.wav'], unreadable: [{path: 'Bass/new.wav', kind: 'file'}]})
        expect(await refusal(library.plan({kind: 'record', paths: ['Bass/new.wav']})))
            .toMatchObject({code: 'UNREADABLE_FILE', details: ['Bass/new.wav']})
        expect(await carryOut(library, {kind: 'record', paths: ['Bass']}))
            .toMatchObject({affected: 1, skipped: [{path: 'Bass/new.wav', reason: 'unreadable'}]})
        unlock()
        await carryOut(library, RECORD)
        expect(await listed(library)).toEqual(hashes({...FILES, 'Bass/new.wav': 'new', 'Bass/other.wav': 'other'}))
    })

    it('one that can no longer be read when the plan is applied is named, and nothing is recorded', async () => {
        ours.write('new.wav', 'new')
        const plan = await library.plan(RECORD)
        const {head} = await library.status()
        lock('new.wav')
        const refused = await refusal(library.apply(plan))
        expect(refused).toMatchObject({code: 'UNREADABLE_FILE', details: [path.join(ours.folder, 'new.wav')]})
        expect((await library.status()).head).toBe(head)
    })

    it('add and init name what they cannot read', async () => {
        const fresh = createLibraryLab()
        try {
            const files = ['one.wav', 'In/two.wav'].map(name => fresh.writeOutside(name, 'x'))
            fs.chmodSync(files[0], 0o000)
            fs.chmodSync(path.dirname(files[1]), 0o000)
            const refused = await refusal(library.plan({kind: 'add', sources: [path.join(fresh.root, 'outside')], into: ''}))
            expect(refused.code).toBe('UNREADABLE_FILE')
            expect([...refused.details].sort()).toEqual([path.dirname(files[1]), files[0]].sort())
            fresh.write('a.wav', 'x')
            fresh.write('B/b.wav', 'x')
            fs.chmodSync(path.join(fresh.folder, 'a.wav'), 0o000)
            fs.chmodSync(path.join(fresh.folder, 'B'), 0o000)
            const stoppedInit = await refusal(fresh.init())
            expect(stoppedInit.code).toBe('UNREADABLE_FILE')
            expect([...stoppedInit.details].sort()).toEqual(['B', 'a.wav'])
            expect(fresh.traces()).toEqual([])
            fs.chmodSync(path.join(fresh.folder, 'B'), 0o755)
            fs.chmodSync(path.dirname(files[1]), 0o755)
        } finally {
            fresh.cleanUp()
        }
    })

    it('trouble that is not about the file is an error, as before', async () => {
        ours.write(KICK, 'own')
        jest.spyOn(fs, 'createReadStream').mockImplementation(() => {
            throw Object.assign(new Error('too many open files'), {code: 'EMFILE'})
        })
        await expect(library.status()).rejects.toMatchObject({code: 'EMFILE'})
        await expect(library.plan(MOVE)).rejects.toMatchObject({code: 'EMFILE'})
    })
})

onlyOwner('a merge', () => {
    /** What the other machine does to the sample whose file cannot be read here, and where it is then. */
    const THEIRS: Record<string, {work: () => Promise<unknown>; at: string | null}> = {
        edits: {work: () => edit(theirs, KICK, 'kick 2'), at: KICK},
        moves: {work: () => carryOut(other, {kind: 'move', from: KICK, to: 'Kits/kick.wav'}), at: 'Kits/kick.wav'},
        deletes: {work: () => carryOut(other, {kind: 'delete', path: KICK}), at: null},
        replaces: {
            work: async () => {
                await carryOut(other, {kind: 'move', from: KICK, to: 'Kits/kick.wav'})
                await carryOut(other, {kind: 'move', from: 'Bass/sub.wav', to: KICK})
            },
            at: 'Kits/kick.wav',
        },
    }

    describe.each(PARTS)('past %s', name => {
        beforeEach(() => ours.write(KICK, 'own'))

        async function expectKept(at: string | null): Promise<void> {
            // Something else that came is there.
            expect(ours.read('Pads/pad.wav')).toBe('pad')
            const status = await library.status()
            expect(status.pending).toBe(false)
            expect(status.scan).toMatchObject({missing: [], edited: [], unknown: []})
            await carryOut(library, {kind: 'move', from: 'Pads/pad.wav', to: 'pad.wav'})
            unlock()
            expect(ours.read(KICK)).toBe('own')
            // It is still known for the edit of its sample that it is.
            const {scan} = await library.status()
            expect(scan).toMatchObject({edited: [{path: KICK}], unknown: [], unreadable: []})
            await carryOut(library, RECORD)
            const files = ours.snapshot()
            expect(await listed(library)).toEqual(hashes(files))
            expect(Object.values(files)).toContain('own')
            expect((await library.status()).waiting).toEqual([])
            if (at === 'Kits/kick.wav') {
                expect(files[at]).toBe('own')
            }
        }

        it.each(Object.keys(THEIRS))('that %s its sample finishes, and leaves it alone', async what => {
            const {work, at} = THEIRS[what]
            await work()
            await carryOut(other, MOVE)
            await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Drums'})
            HIDDEN[name].hide()
            expect(await pull(ours, theirs)).toMatchObject({merged: 'forwarded'})
            await expectKept(at)
            expect(ours.read('Drums/hat.wav')).toBe('hat')
        })

        it.each(STEPS)('finishes after it was stopped at %s, also when the state is lost', async step => {
            await THEIRS.moves.work()
            await carryOut(other, MOVE)
            HIDDEN[name].hide()
            await stopped(pull(ours, theirs, stoppingAt(step)))
            if (step === 'committed' || step === 'projected') {
                fs.rmSync(stateOf(ours))
            }
            await library.status()
            expect(await pull(ours, theirs)).toMatchObject({missing: []})
            expect(await library.status()).toMatchObject({pending: false, scan: {missing: [], edited: [], unknown: []}})
            unlock()
            expect(ours.read(KICK)).toBe('own')
            await carryOut(library, {kind: 'move', from: 'Pads/pad.wav', to: 'pad.wav'})
            await carryOut(library, RECORD)
            expect(await listed(library)).toEqual(hashes(ours.snapshot()))
            expect(Object.entries(ours.snapshot()).filter(([, content]) => content === 'own')).toHaveLength(1)
            expect(ours.snapshot()).toMatchObject({'pad.wav': 'pad', 'Drums/snare.wav': 'snare'})
        })
    })

    it.each(['moves', 'edits', 'deletes'])('that %s its sample leaves alone a file that looks unchanged but cannot be read', async what => {
        const {work, at} = THEIRS[what]
        await work()
        ours.editSecretly(KICK, 'mine')
        lock(KICK)
        const result = await pull(ours, theirs)
        expect(result.kept).toEqual([at ?? KICK])
        expect(await library.status()).toMatchObject({pending: false, waiting: at === null ? [] : [at],
            scan: {missing: [], edited: [], unknown: [], unreadable: [{path: KICK}]}})
        unlock()
        expect(ours.read(KICK)).toBe('mine')
        // Once it can be read, it follows its sample, with the edit.
        await library.finishPending()
        await carryOut(library, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
        expect(ours.read(at ?? KICK)).toBe('mine')
        expect(ours.has(KICK)).toBe(what !== 'moves')
    })

    it('leaves an unreadable new file alone where it brings a sample', async () => {
        await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Drums'})
        ours.write('Drums/hat.wav', 'mine')
        lock('Drums/hat.wav')
        expect(await pull(ours, theirs)).toMatchObject({kept: ['Drums/hat.wav']})
        expect(await library.status()).toMatchObject({waiting: ['Drums/hat.wav'], scan: {unknown: [], unreadable: [{path: 'Drums/hat.wav'}]}})
        unlock()
        expect(ours.read('Drums/hat.wav')).toBe('mine')
        expect((await library.status()).scan.unknown).toEqual(['Drums/hat.wav'])
    })

    it('is recorded even if the whole library folder cannot be read', async () => {
        await THEIRS.edits.work()
        ours.write(KICK, 'own')
        lock('.')
        expect(await pull(ours, theirs)).toMatchObject({merged: 'forwarded', kept: [KICK]})
        unlock()
        expect(ours.snapshot()).toEqual({...FILES, [KICK]: 'own'})
        expect((await library.status()).scan).toMatchObject({missing: [], unknown: [], edited: [{path: KICK}]})
    })
})
