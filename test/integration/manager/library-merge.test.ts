/** Bringing the changes of another machine into a library, and its folder with them. */
import fs from "node:fs"
import path from "node:path"
import {openJournal} from "@/manager/journal/git-journal"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {
    carryOut, Contents, createLibraryLab, filesIn, hashes, LibraryLab, listed, refusal, runner, stoppingAt, stopped,
} from "./library-lab"
import {hashOf} from "./sample-folder"
import {
    CLEAN, copyName, createTwin, deliver, edit, expectBoth, inHashOrder, journalOf, machineOf, mergeOnly, noteOf, pull, stateOf,
} from "./twin-lab"

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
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

async function changeAll(): Promise<void> {
    await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Drums'})
    await carryOut(other, {kind: 'move', from: 'Bass', to: 'Low'})
    await edit(theirs, 'Drums/kick.wav', 'kick 2')
    await carryOut(other, {kind: 'delete', path: 'Drums/snare.wav'})
}
const CHANGED = {'Drums/hat.wav': 'hat', 'Drums/kick.wav': 'kick 2', 'Low/sub.wav': 'sub'}

it('applies the other library\'s adds, moves, edits and deletes to the folder', async () => {
    await changeAll()
    const {head} = await other.status()
    expect(await pull(ours, theirs))
        .toEqual({change: head, affected: 4, skipped: [], kept: [], missing: [], merged: 'forwarded'})
    await expectAlike(CHANGED)
})

it('does so too when this library has changes of its own', async () => {
    await changeAll()
    await carryOut(library, {kind: 'add', sources: [ours.writeOutside('pad.wav', 'pad')], into: 'Pads'})
    const result = await pull(ours, theirs)
    expect(result).toMatchObject({affected: 4, kept: [], missing: [], merged: 'merged'})
    expect((await library.status()).head).toBe(result.change)
    expect((await library.show(result.change)).change)
        .toMatchObject({kind: 'merge', machine: machineOf(ours), machineName: 'studio',
            summary: 'Merge the changes of another machine', from: machineOf(theirs), fromName: 'laptop'})
    expect(await pull(theirs, ours)).toMatchObject({change: result.change, affected: 1, merged: 'forwarded'})
    await expectAlike({...CHANGED, 'Pads/pad.wav': 'pad'})
})

it('puts both versions in the folder when both edited one sample', async () => {
    const [first, second] = inHashOrder('from us', 'from them')
    await edit(ours, 'Drums/kick.wav', 'from us')
    await edit(theirs, 'Drums/kick.wav', 'from them')
    expect(await pull(ours, theirs)).toMatchObject({merged: 'merged', kept: [], missing: []})
    await pull(theirs, ours)
    await expectAlike({...FILES, 'Drums/kick.wav': first, [copyName('Drums/kick.wav', second)]: second})
})

describe('a merge that brings nothing', () => {
    it('changes nothing and says so', async () => {
        ours.write('Drums/kick.wav', 'mine')
        const look = async () =>
            ({head: (await library.status()).head, files: ours.snapshot(), changes: await library.log()})
        const before = await look()
        const nothing = {change: before.head, affected: 0, skipped: [], kept: [], missing: [], merged: 'nothing-new'}
        expect(await pull(ours, theirs)).toEqual(nothing)
        expect(await pull(ours, theirs)).toEqual(nothing)
        expect(await look()).toEqual(before)
        expect(fs.existsSync(noteOf(ours))).toBe(false)
    })

    it('still finishes and reports what was pending', async () => {
        await stopped(carryOut(await ours.open(stoppingAt('committed')), {kind: 'delete', path: 'Drums'}))
        ours.write('Drums/kick.wav', 'mine')
        expect(await pull(ours, theirs)).toMatchObject({affected: 0, kept: ['Drums/kick.wav'], merged: 'nothing-new'})
        expect(ours.snapshot()).toEqual({'Drums/kick.wav': 'mine', 'Bass/sub.wav': 'sub'})
    })
})

it('changes nothing if the journal is refused, not even what was pending', async () => {
    await stopped(carryOut(await ours.open(stoppingAt('committed')), {kind: 'delete', path: 'Drums'}))
    const {head} = await library.status()
    const stranger = createLibraryLab()
    try {
        await stranger.init({'x.wav': 'x'})
        expect(await refusal(mergeOnly(ours, stranger))).toMatchObject({code: 'JOURNAL_REFUSED'})
        expect(await refusal(library.mergeFrom(path.join(stranger.root, 'none'), machineOf(theirs))))
            .toMatchObject({code: 'NO_LIBRARY'})
    } finally {
        stranger.cleanUp()
    }
    expect(await library.status()).toMatchObject({head, pending: true})
    expect(ours.snapshot()).toEqual(FILES)
})

it('holds the lock, as any other operation does', async () => {
    await changeAll()
    const attempts: Promise<unknown>[] = []
    await pull(ours, theirs, {
        onStep: step => {
            // Not at the last ones, when the lock is about to be given back.
            if (step === 'stored' || step === 'noted') {
                attempts.push(refusal(library.finishPending()))
            }
        },
    })
    expect(await Promise.all(attempts)).toMatchObject([{code: 'LOCKED'}, {code: 'LOCKED'}])
})

describe('never overwrites an unrecorded edit of a sample that the other side changed or moved', () => {
    const CASES: Record<string, {change: () => Promise<unknown>; files: Contents; kept: string[]}> = {
        moved: {
            change: () => carryOut(other, {kind: 'move', from: 'Drums/kick.wav', to: 'Kit/kick.wav'}),
            files: {'Kit/kick.wav': 'mine', 'Drums/snare.wav': 'snare'}, kept: [],
        },
        edited: {
            change: () => edit(theirs, 'Drums/kick.wav', 'theirs'),
            files: {'Drums/kick.wav': 'mine', 'Drums/snare.wav': 'snare'}, kept: ['Drums/kick.wav'],
        },
        'edited and moved': {
            change: async () => {
                await edit(theirs, 'Drums/kick.wav', 'theirs')
                await carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})
            },
            files: {'Kit/kick.wav': 'mine', 'Kit/snare.wav': 'snare'}, kept: ['Kit/kick.wav'],
        },
        deleted: {
            change: () => carryOut(other, {kind: 'delete', path: 'Drums/kick.wav'}),
            files: {'Drums/kick.wav': 'mine', 'Drums/snare.wav': 'snare'}, kept: ['Drums/kick.wav'],
        },
        'replaced by another sample': {
            change: async () => {
                await carryOut(other, {kind: 'delete', path: 'Drums/kick.wav'})
                await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('kick.wav', 'another')], into: 'Drums'})
            },
            files: {'Drums/kick.wav': 'mine', 'Drums/snare.wav': 'snare'}, kept: ['Drums/kick.wav'],
        },
    }

    it.each(Object.keys(CASES).flatMap(name => [[name, false], [name, true]] as const))(
        '%s (with a change of our own: %s)', async (name, isApart) => {
            const {change, files, kept} = CASES[name]
            if (isApart) {
                await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
            }
            ours.write('Drums/kick.wav', 'mine')
            await change()
            expect((await pull(ours, theirs)).kept).toEqual(kept)
            expect(ours.snapshot()).toEqual({...files, [isApart ? 'Low/sub.wav' : 'Bass/sub.wav']: 'sub'})
            expect((await library.status()).scan.edited).toMatchObject([{base: {hash: hashOf('kick')}}])

            const others = Object.values(await listed(library)).filter(hash => hash !== hashOf('kick'))
            await carryOut(library, RECORD)
            expect(Object.values(await listed(library))).toEqual(expect.arrayContaining([...others, hashOf('mine')]))
            await pull(theirs, ours)
            await expectAlike(ours.snapshot())
        })

    it('renamed, because another sample wanted the name', async () => {
        await carryOut(library, {kind: 'add', sources: [ours.writeOutside('new.wav', 'of us')], into: ''})
        await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('new.wav', 'of them')], into: ''})
        ours.write('new.wav', 'mine')
        theirs.write('new.wav', 'yours')
        await pull(ours, theirs)
        await pull(theirs, ours)
        // One of the two keeps the name. Each edit goes where its own sample goes.
        const now = await listed(library)
        const renamed = Object.keys(now).find(name => name.startsWith('new (conflict ')) ?? ''
        const isOurs = now[renamed] === hashOf('of us')
        const both = (name: string, other: string): Contents => ({...FILES, 'new.wav': name, [renamed]: other})
        expect(ours.snapshot()).toEqual(isOurs ? both('of them', 'mine') : both('mine', 'of them'))
        expect(theirs.snapshot()).toEqual(isOurs ? both('yours', 'of us') : both('of us', 'yours'))
        await carryOut(library, RECORD)
        await carryOut(other, RECORD)
        await pull(ours, theirs)
        await pull(theirs, ours)
        await expectAlike(isOurs ? both('yours', 'mine') : both('mine', 'yours'))
    })
})

describe('keeps both versions when an edit begun before the merge is recorded after it', () => {
    it('of a sample that only the other side changed', async () => {
        await edit(theirs, 'Drums/kick.wav', 'theirs')
        ours.write('Drums/kick.wav', 'mine')
        await pull(ours, theirs)
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        await expectAlike({...FILES, 'Drums/kick.wav': 'theirs', 'Drums/kick (edited copy).wav': 'mine'})
    })

    const [low, high] = inHashOrder('version one', 'version two')
    it.each([[low, high], [high, low]])('of a sample that both changed (%s here, %s there)', async (here, there) => {
        await edit(ours, 'Drums/kick.wav', here)
        await edit(theirs, 'Drums/kick.wav', there)
        ours.write('Drums/kick.wav', 'mine')
        await pull(ours, theirs)
        expect(ours.read('Drums/kick.wav')).toBe('mine')
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        // An edit of the version that is shown goes on from it; one of the other gets a name of its own.
        await expectAlike({...FILES, [copyName('Drums/kick.wav', high)]: high, ...here === low
            ? {'Drums/kick.wav': 'mine'} : {'Drums/kick.wav': low, 'Drums/kick (edited copy).wav': 'mine'}})
    })
})

it('undoes a change of the other machine, and refuses to undo a merge with NOTHING_TO_DO', async () => {
    const change = await edit(theirs, 'Drums/kick.wav', 'theirs')
    await carryOut(library, {kind: 'move', from: 'Drums/kick.wav', to: 'kick.wav'})
    const {change: merge} = await pull(ours, theirs)
    for (const at of [{}, {path: 'kick.wav'}]) {
        expect(await refusal(library.plan({kind: 'undo', change: merge, ...at})))
            .toMatchObject({code: 'NOTHING_TO_DO', details: [merge]})
        expect(await refusal(library.plan({kind: 'redo', change: merge, ...at}))).toMatchObject({code: 'NOT_FOUND'})
    }
    await carryOut(library, {kind: 'undo', change})
    await pull(theirs, ours)
    const rest = {'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
    await expectAlike({'kick.wav': 'kick', ...rest})
    await carryOut(other, {kind: 'redo', change})
    await pull(ours, theirs)
    await expectAlike({'kick.wav': 'theirs', ...rest})
})

it('log by path lists the changes themselves, not the merges that brought them', async () => {
    const change = await edit(theirs, 'Drums/kick.wav', 'theirs')
    await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
    const {change: merge} = await pull(ours, theirs)
    expect((await library.show(merge)).deltas).toMatchObject([{before: {path: 'Drums/kick.wav'}}])
    const found = await library.log({path: 'Drums/kick.wav'})
    expect(found.map(({id, kind}) => kind === 'init' ? kind : id)).toEqual([change, 'init'])
    expect((await library.log()).map(({id}) => id)).toContain(merge)
})

describe.each([['merged', true], ['forwarded', false]] as const)('a merge that was killed (%s)', (_, isApart) => {
    /** The other side edits a sample, moves it with the one that has an unrecorded edit here, and adds one. */
    async function kill(): Promise<void> {
        await edit(theirs, 'Drums/snare.wav', 'snare 2')
        await carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})
        await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('late.wav', 'late')], into: ''})
        if (isApart) {
            await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
        }
        ours.write('Drums/kick.wav', 'mine')
        const before = ours.snapshot()
        await stopped(pull(ours, theirs, stoppingAt('committed')))
        expect(ours.snapshot()).toEqual(before)
        expect(await library.status()).toMatchObject({pending: true})
    }
    const after = {
        'Kit/kick.wav': 'mine', 'Kit/snare.wav': 'snare 2', 'late.wav': 'late',
        [isApart ? 'Low/sub.wav' : 'Bass/sub.wav']: 'sub',
    }

    async function expectFinished(): Promise<void> {
        expect(await library.finishPending()).toMatchObject({kept: [], missing: []})
        expect(ours.snapshot()).toEqual(after)
        expect((await library.status()).scan)
            .toMatchObject({edited: [{path: 'Kit/kick.wav', base: {hash: hashOf('kick')}}], unknown: []})
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        await expectAlike(after)
    }

    it('finishes a merge that was killed before the folder followed, keeping an unrecorded edit', async () => {
        await kill()
        await expectFinished()
    })

    it('does the same when the note of the folder\'s state is lost too', async () => {
        await kill()
        fs.rmSync(stateOf(ours))
        await expectFinished()
    })

    it('then takes no new file for an edit of a sample that the folder never had', async () => {
        ours.write('late.wav', 'not that')
        await kill()
        fs.rmSync(stateOf(ours))
        expect(await library.finishPending()).toMatchObject({kept: ['late.wav']})
        expect(ours.read('late.wav')).toBe('not that')
        expect((await library.status()).scan).toMatchObject({unknown: ['late.wav'], edited: [{path: 'Kit/kick.wav'}]})
    })
})

describe('identical audio, when a merge was killed before the folder followed and the state is lost', () => {
    const FIRST = {'a.wav': 'same', 'b.wav': 'same'}
    beforeEach(async () => {
        for (const lab of [ours, theirs]) {
            lab.cleanUp()
        }
        ours = createLibraryLab()
        await ours.init(FIRST)
        theirs = createTwin(ours)
        library = await ours.open()
        other = await theirs.open()
    })

    const moveThere = async (...moves: readonly (readonly [string, string])[]): Promise<void> => {
        for (const [from, to] of moves) {
            await carryOut(other, {kind: 'move', from, to})
        }
    }
    const swapThere = (): Promise<void> => moveThere(['a.wav', 'x.wav'], ['b.wav', 'a.wav'], ['x.wav', 'b.wav'])
    const idAt = async (name: string): Promise<string | undefined> =>
        (await library.list()).find(record => record.path === name)?.id

    async function killAndLose(): Promise<void> {
        await stopped(pull(ours, theirs, stoppingAt('committed')))
        fs.rmSync(stateOf(ours))
    }

    it('files that nobody edited follow a swap of their names', async () => {
        await edit(theirs, 'a.wav', 'a 2')
        await swapThere()
        await killAndLose()
        expect(await library.finishPending()).toMatchObject({kept: [], missing: []})
        await expectAlike({'a.wav': 'same', 'b.wav': 'a 2'})
    })

    it('an unrecorded edit stays with its sample in a swap', async () => {
        const id = await idAt('a.wav')
        await swapThere()
        ours.write('a.wav', 'mine')
        await killAndLose()
        expect(await library.finishPending()).toMatchObject({kept: []})
        expect((await library.status()).scan).toMatchObject({unknown: [], edited: [{path: 'b.wav', base: {id}}]})
        await carryOut(library, RECORD)
        expect(await idAt('b.wav')).toBe(id)
        await pull(theirs, ours)
        await expectAlike({'a.wav': 'same', 'b.wav': 'mine'})
    })

    it('so it does if the other side edited that sample too', async () => {
        const id = await idAt('a.wav')
        await edit(theirs, 'a.wav', 'a 2')
        await swapThere()
        ours.write('a.wav', 'mine')
        await killAndLose()
        expect(await library.finishPending()).toMatchObject({kept: ['b.wav']})
        expect(ours.snapshot()).toEqual({'a.wav': 'same', 'b.wav': 'mine'})
        expect((await library.status()).scan)
            .toMatchObject({unknown: [], edited: [{path: 'b.wav', base: {id, hash: hashOf('same')}}]})
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        await expectAlike({'a.wav': 'same', 'b.wav': 'a 2', 'b (edited copy).wav': 'mine'})
    })

    it('an unrecorded edit stays with its sample in a chain of moves', async () => {
        const id = await idAt('a.wav')
        await moveThere(['b.wav', 'c.wav'], ['a.wav', 'b.wav'])
        ours.write('a.wav', 'mine')
        await killAndLose()
        expect(await library.finishPending()).toMatchObject({kept: []})
        expect((await library.status()).scan).toMatchObject({unknown: [], edited: [{path: 'b.wav', base: {id}}]})
        await carryOut(library, RECORD)
        expect(await idAt('b.wav')).toBe(id)
        await pull(theirs, ours)
        await expectAlike({'b.wav': 'mine', 'c.wav': 'same'})
    })

    // From the tenth on, everything is done.
    it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])(
        'so it is when the folder followed only partly, killed at %i, and status says so beforehand', async left => {
            const ids = {a: await idAt('a.wav'), b: await idAt('b.wav')}
            await swapThere()
            ours.write('a.wav', 'mine a')
            ours.write('b.wav', 'mine b')
            await stopped(pull(ours, theirs, stoppingAt('committed')))
            expect(await runAndKill({left, afterwards: left % 2 === 0, only: ['rename', 'link', 'unlink']},
                () => library.finishPending())).toBe(true)
            fs.rmSync(stateOf(ours), {force: true})
            const before = {data: filesIn(ours.data), folder: ours.snapshot()}
            const {scan} = await library.status()
            expect({data: filesIn(ours.data), folder: ours.snapshot()}).toEqual(before)
            // A file that is on its way is not in the folder. Those that are belong to the right samples.
            for (const {path: name, base} of scan.edited) {
                expect({name, id: base.id}).toEqual({name, id: ours.read(name) === 'mine a' ? ids.a : ids.b})
            }
            expect(scan.unknown).toEqual([])
            await library.finishPending()
            expect(ours.snapshot()).toEqual({'a.wav': 'mine b', 'b.wav': 'mine a'})
            const {scan: {edited}} = await library.status()
            expect(edited.map(({path: name, base: {id}}) => [name, id]).sort()).toEqual([['a.wav', ids.b], ['b.wav', ids.a]])
        })
})

describe('a conflict copy that a later merge drops', () => {
    const [first, second] = inHashOrder('version one', 'version two')
    const copy = copyName('Drums/kick.wav', second)
    const [lower, higher] = inHashOrder(first, 'version three')
    const after = {...FILES, 'Drums/kick.wav': lower, [copyName('Drums/kick.wav', higher)]: higher}

    /** The other machine then edits on from its own version, which only the copy shows. */
    async function makeCopy(): Promise<void> {
        await edit(ours, 'Drums/kick.wav', first)
        await edit(theirs, 'Drums/kick.wav', second)
        await pull(ours, theirs)
        expect(ours.read(copy)).toBe(second)
        await edit(theirs, 'Drums/kick.wav', 'version three')
    }

    it('leaves the folder, and counts among what the merge altered', async () => {
        await makeCopy()
        const result = await pull(ours, theirs)
        const {deltas} = await library.show(result.change)
        expect(deltas.filter(delta => delta.after === null)).toMatchObject([{before: {path: copy}}])
        expect(result.affected).toBe(deltas.length)
        await pull(theirs, ours)
        await expectAlike(after)
    })

    it.each([false, true])('keeps an unrecorded edit of a copy that the merge drops, as a file that is not in the library'
        + ' (killed, with the state lost: %s)', async isKilled => {
        await makeCopy()
        ours.write(copy, 'mine')
        if (isKilled) {
            await stopped(pull(ours, theirs, stoppingAt('committed')))
            fs.rmSync(stateOf(ours))
            expect(await library.finishPending()).toMatchObject({kept: [copy]})
        } else {
            expect((await pull(ours, theirs)).kept).toEqual([copy])
        }
        expect(ours.snapshot()).toEqual({...after, [copy]: 'mine'})
        expect(await listed(library)).toEqual(hashes(after))
        expect((await library.status()).scan.edited).toMatchObject([{path: copy, base: {hash: hashOf(second)}}])
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        await expectAlike({...after, [copy]: 'mine'})
    })

    it('counts among what finishing a killed merge altered, and its history can still be read', async () => {
        await makeCopy()
        await stopped(pull(ours, theirs, stoppingAt('committed')))
        const {head} = await library.status()
        expect(await library.finishPending()).toMatchObject({affected: (await library.show(head)).deltas.length})
        // Without the state, the versions of a sample are read from the whole history.
        ours.write('Drums/kick.wav', 'mine')
        fs.rmSync(stateOf(ours))
        expect(await library.finishPending()).toMatchObject({kept: ['Drums/kick.wav']})
        await carryOut(library, RECORD)
        await pull(theirs, ours)
        await expectAlike({...after, 'Drums/kick (edited copy).wav': 'mine'})
    })

    it('stays as a last copy if the store has lost its audio, and is not missed once the owner removes it', async () => {
        await makeCopy()
        deliver(theirs, ours)
        fs.rmSync(path.join(ours.data, 'store', hashOf(second).slice(0, 2), hashOf(second)))
        expect((await mergeOnly(ours, theirs)).kept).toEqual([copy])
        expect(await library.status()).toMatchObject({lastCopies: [copy], waiting: [], scan: CLEAN})
        ours.remove(copy)
        expect(await library.status()).toMatchObject({lastCopies: [], waiting: [], scan: CLEAN})
    })
})

it('ignores a note of recorded files unless the one change after it is this machine\'s own', async () => {
    ours.write('Drums/kick.wav', 'mine')
    await stopped(carryOut(await ours.open(stoppingAt('noted')), RECORD))
    expect(fs.existsSync(noteOf(ours))).toBe(true)
    // The one change that now follows the noted head is of the other machine.
    await edit(theirs, 'Drums/kick.wav', 'theirs')
    deliver(theirs, ours)
    const journal = await openJournal(runner, journalOf(ours), {id: machineOf(ours), name: 'studio'}, () => new Date())
    const head = await journal.receive({kind: 'folder', folder: journalOf(theirs)}, machineOf(theirs))
    await journal.moveTo(await journal.head(), head)

    expect(await library.finishPending()).toMatchObject({change: head, affected: 1, kept: ['Drums/kick.wav']})
    expect(ours.read('Drums/kick.wav')).toBe('mine')
    expect((await library.status()).scan.edited)
        .toMatchObject([{path: 'Drums/kick.wav', base: {hash: hashOf('kick')}}])
})
