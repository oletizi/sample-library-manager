/** Ordinary changes in a library that has conflicts, and undo among the changes of several machines. */
import fs from "node:fs"
import path from "node:path"
import {SampleLibrary} from "@/manager/sample-library"
import {ChangeId, Operation} from "@/manager/types"
import {carryOut, Contents, createLibraryLab, hashes, LibraryLab, listed, refusal, stoppingAt, stopped} from "./library-lab"
import {hashOf} from "./sample-folder"
import {copyName, createTwin, edit, inHashOrder, pull} from "./twin-lab"

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Bass/low.wav': 'low'}
const CLEAN = {missing: [], edited: [], unknown: [], unsupported: []}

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

async function exchange(): Promise<void> {
    await pull(ours, theirs)
    await pull(theirs, ours)
}

async function expectAlike(files: Contents): Promise<void> {
    for (const lab of [ours, theirs]) {
        const opened = await lab.open()
        expect(lab.snapshot()).toEqual(files)
        expect(await listed(opened)).toEqual(hashes(files))
        expect(await opened.status()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
    }
}

const move = (from: string, to: string): Operation => ({kind: 'move', from, to})

describe('a change in a library with conflicts alters only what was asked for', () => {
    const [first, second] = inHashOrder('version one', 'version two')
    const copy = copyName('Drums/kick.wav', second)
    /** The one of the two samples at new.wav that had to take another name. */
    let renamed: string
    let shown: Contents

    /** One sample edited twice, one moved twice, two that want one name, and one both edited and deleted. */
    beforeEach(async () => {
        await edit(ours, 'Drums/kick.wav', first)
        await edit(theirs, 'Drums/kick.wav', second)
        await carryOut(library, move('Drums/snare.wav', 'Drums/a.wav'))
        await carryOut(other, move('Drums/snare.wav', 'Drums/b.wav'))
        await carryOut(library, {kind: 'add', sources: [ours.writeOutside('new.wav', 'of us')], into: ''})
        await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('new.wav', 'of them')], into: ''})
        await carryOut(library, {kind: 'delete', path: 'Bass/sub.wav'})
        await edit(theirs, 'Bass/sub.wav', 'sub 2')
        await exchange()
        shown = ours.snapshot()
        renamed = Object.keys(shown).find(name => name.startsWith('new (conflict ')) ?? ''
        expect(Object.keys(shown).sort()).toEqual(
            ['Bass/low.wav', 'Bass/sub.wav', copy, 'Drums/a.wav', 'Drums/kick.wav', renamed, 'new.wav'].sort())
        await expectAlike(shown)
    })

    const without = (...names: string[]): Contents =>
        Object.fromEntries(Object.entries(shown).filter(([name]) => !names.includes(name)))

    /** Carries out the operation here, and expects these files, with all that both have untouched on the disk. */
    async function expectOnly(operation: Operation, wanted: Contents): Promise<ChangeId> {
        const look = (name: string): string => {
            const {ino, mtimeMs} = fs.statSync(path.join(ours.folder, name))
            return `${name} ${ino} ${mtimeMs}`
        }
        const before = ours.snapshot()
        const same = Object.keys(before).filter(name => wanted[name] === before[name])
        const files = same.map(look)
        const {change, kept, missing, skipped} = await carryOut(library, operation)
        expect({kept, missing, skipped}).toEqual({kept: [], missing: [], skipped: []})
        expect(ours.snapshot()).toEqual(wanted)
        expect(same.map(look)).toEqual(files)
        await pull(theirs, ours)
        await expectAlike(wanted)
        return change
    }

    test.each([['the sample', 'Drums/kick.wav'], ['its copy', copy]])('record: an edit of %s', async (_, name) => {
        ours.write(name, 'mine')
        const wanted = {...shown, [name]: 'mine'}
        const change = await expectOnly({kind: 'record'}, wanted)
        await expectOnly({kind: 'undo', change}, shown)
        await expectOnly({kind: 'redo', change}, wanted)
    })

    test('move: a folder that holds a sample and its copy', async () => {
        const wanted = {
            ...without('Drums/kick.wav', copy, 'Drums/a.wav'),
            'Kit/kick.wav': first, [copy.replace('Drums/', 'Kit/')]: second, 'Kit/a.wav': 'snare',
        }
        const change = await expectOnly(move('Drums', 'Kit'), wanted)
        await expectOnly({kind: 'undo', change}, shown)
    })

    test('move: a copy alone', () => expectOnly(move(copy, 'mine.wav'), {...without(copy), 'mine.wav': second}))

    const NAMES: Record<string, () => string> = {
        'the sample': () => 'Drums/kick.wav', 'its copy': () => copy, 'the holder of a name': () => 'new.wav',
        'the one renamed': () => renamed, 'one deleted elsewhere': () => 'Bass/sub.wav',
    }
    test.each(Object.keys(NAMES))('delete: %s', async which => {
        const name = NAMES[which]()
        const change = await expectOnly({kind: 'delete', path: name}, without(name))
        await expectOnly({kind: 'undo', change}, shown)
    })

    test('add: at the place that a sample was also moved to', () => expectOnly(
        {kind: 'add', sources: [ours.writeOutside('b.wav', 'another')], into: 'Drums'}, {...shown, 'Drums/b.wav': 'another'}))

    test('a change made elsewhere before the merge is undone here', async () => {
        const [change] = (await library.log({path: 'Bass/sub.wav'})).filter(({kind}) => kind === 'edit')
        await expectOnly({kind: 'undo', change: change.id}, {...shown, 'Bass/sub.wav': 'sub'})
    })
})

describe('undo of a change on a sample that has conflicts now', () => {
    /** Undoes the change that is not shown, which is reported and alters nothing, and then the one that is. */
    async function undoBoth(hidden: ChangeId, visible: ChangeId, at: string, after: Contents): Promise<void> {
        await exchange()
        const before = ours.snapshot()
        const {head} = await library.status()
        expect(await carryOut(library, {kind: 'undo', change: hidden}))
            .toMatchObject({change: head, affected: 0, skipped: [{path: at, reason: 'changed-since'}]})
        expect(ours.snapshot()).toEqual(before)
        expect(await carryOut(library, {kind: 'undo', change: visible})).toMatchObject({affected: 1, skipped: []})
        await pull(theirs, ours)
        await expectAlike(after)
    }

    test('takes back the place that is shown, and leaves one that is not', async () => {
        const {change: visible} = await carryOut(library, move('Bass/sub.wav', 'Bass/a.wav'))
        const {change: hidden} = await carryOut(other, move('Bass/sub.wav', 'Bass/b.wav'))
        await undoBoth(hidden, visible, 'Bass/a.wav', FILES)
    })

    test('takes back the audio that is shown, and the other version stays as it was', async () => {
        const [first, second] = inHashOrder('version one', 'version two')
        const visible = await edit(ours, 'Bass/sub.wav', first)
        const hidden = await edit(theirs, 'Bass/sub.wav', second)
        await undoBoth(hidden, visible, 'Bass/sub.wav', {...FILES, [copyName('Bass/sub.wav', second)]: second})
    })

    test('leaves an added sample that was given another name', async () => {
        const {change: mine} = await carryOut(library, {kind: 'add', sources: [ours.writeOutside('n.wav', 'one')], into: ''})
        const {change: yours} = await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('n.wav', 'two')], into: ''})
        await exchange()
        const isMineRenamed = (await listed(library))['n.wav'] === hashOf('two')
        expect(await carryOut(library, {kind: 'undo', change: isMineRenamed ? mine : yours}))
            .toMatchObject({affected: 0, skipped: [{reason: 'changed-since'}]})
        const files = ours.snapshot()
        await carryOut(library, {kind: 'undo', change: isMineRenamed ? yours : mine})
        const {'n.wav': _, ...rest} = files
        expect(ours.snapshot()).toEqual(rest)
    })
})

describe('redo by the change, when two machines undid it at once', () => {
    let change: ChangeId
    let undos: ChangeId[]
    beforeEach(async () => {
        change = (await carryOut(library, move('Drums', 'Kit'))).change
        await exchange()
        undos = []
        for (const each of [library, other]) {
            undos.push((await carryOut(each, {kind: 'undo', change})).change)
        }
        await exchange()
        await expectAlike(FILES)
    })

    test('takes the same undo on either machine, and brings all of it back', async () => {
        const [lowest] = [...undos].sort()
        for (const each of [library, other]) {
            expect((await each.plan({kind: 'redo', change})).meta.target).toBe(lowest)
        }
        await carryOut(library, {kind: 'redo', change})
        await pull(theirs, ours)
        await expectAlike({
            'Kit/kick.wav': 'kick', 'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Bass/low.wav': 'low',
        })
        // The other undo has nothing left that could be redone.
        expect(await library.plan({kind: 'redo', change})).toMatchObject({deltas: [], ingests: []})
    })

    test('still names the undos to choose from if one was made knowing of the other', async () => {
        await carryOut(library, {kind: 'redo', change})
        const {change: again} = await carryOut(library, {kind: 'undo', change})
        const left = [...undos].sort()[1]
        const {code, details} = await refusal(library.plan({kind: 'redo', change}))
        expect({code, details: [...details].sort()}).toEqual({code: 'NOT_FOUND', details: [left, again].sort()})
    })
})

test('a killed merge is finished rightly when the clocks of the machines are far apart', async () => {
    const at = (year: number) => ({now: () => new Date(`${year}-06-01T00:00:00Z`)})
    const [late, early] = [await ours.open(at(2038)), await theirs.open(at(1999))]
    await carryOut(early, move('Bass/low.wav', 'Bass/lower.wav'))
    await carryOut(late, move('Drums/kick.wav', 'kick.wav'))
    await carryOut(early, move('Drums/snare.wav', 'snare.wav'))
    await stopped(pull(ours, theirs, {...at(2038), ...stoppingAt('committed')}))
    expect(await library.finishPending()).toMatchObject({affected: 2, kept: [], missing: []})
    await pull(theirs, ours)
    await expectAlike({'kick.wav': 'kick', 'snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Bass/lower.wav': 'low'})
})
