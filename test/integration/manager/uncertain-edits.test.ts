/**
 * After the folder's state was lost, a file that is not the version of the sample at its path is matched with that
 * sample by its place only. It can be something else, so nothing may take it for an edit without asking.
 */
import fs from "node:fs"
import path from "node:path"
import {withCurrentFiles} from "@/manager/current-files"
import {FolderScan} from "@/manager/folder-scanner"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {carryOut, Contents, createLibraryLab, filesIn, LibraryLab, stoppingAt, stopped} from "./library-lab"
import {createTwin, edit, expectBoth, pull, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const KICK = 'Drums/kick.wav'
const RECORD: Operation = {kind: 'record'}
const recordOf = (...paths: string[]): Operation => ({kind: 'record', paths})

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

const loseState = (): void => fs.rmSync(stateOf(ours))
const move = (from: string, to: string): Operation => ({kind: 'move', from, to})

/** The edits by path, each with whether it is told to be uncertain. */
async function edits(): Promise<Record<string, boolean>> {
    const {edited}: FolderScan = (await library.status()).scan
    return Object.fromEntries(edited.map(({path: name, base}) => [name, 'uncertain' in base]))
}

const idAt = async (name: string): Promise<string | undefined> =>
    (await library.list()).find(record => record.path === name)?.id

interface Case {
    /** What happens on the two machines before the state is lost. */
    readonly happen: () => Promise<unknown>
    /** Where the file is that is not an edit of the sample at its path. */
    readonly at: string
    readonly content: string
    /** What both have when it is recorded under a name of its own. */
    readonly files: Contents
    /** The same if that is done after the state was saved again. */
    readonly filesIfSaved?: Contents
}

const CASES: Record<string, Case> = {
    'an edit of a deleted sample, where another sample waits': {
        happen: async () => {
            ours.write(KICK, 'an edit of the old one')
            await carryOut(other, {kind: 'delete', path: KICK})
            await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('kick.wav', 'another')], into: 'Drums'})
            await pull(ours, theirs)
        },
        at: KICK, content: 'an edit of the old one',
        files: {...FILES, [KICK]: 'another', 'mine.wav': 'an edit of the old one'},
    },
    'a new file of the owner, where a sample waits': {
        happen: async () => {
            ours.write('new.wav', 'a file of the owner')
            await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('new.wav', 'theirs')], into: ''})
            await pull(ours, theirs)
        },
        at: 'new.wav', content: 'a file of the owner',
        files: {...FILES, 'new.wav': 'theirs', 'mine.wav': 'a file of the owner'},
    },
    'a file in the way of a moved sample whose own file was edited': {
        happen: async () => {
            ours.write(KICK, 'an edit of kick')
            ours.write('Kit/kick.wav', 'a file of the owner')
            await carryOut(other, move(KICK, 'Kit/kick.wav'))
            await pull(ours, theirs)
        },
        at: 'Kit/kick.wav', content: 'a file of the owner',
        files: {
            'Kit/kick.wav': 'an edit of kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'mine.wav': 'a file of the owner',
        },
        // By then the other file has been taken for the sample's, so the edit becomes a sample of its own.
        filesIfSaved: {
            'Kit/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'mine.wav': 'a file of the owner',
            [KICK]: 'an edit of kick',
        },
    },
}

describe.each(Object.entries(CASES))('%s', (_, {happen, at, content, files, filesIfSaved = files}) => {
    beforeEach(async () => {
        await happen()
        expect(Object.values(await edits())).not.toContain(true)
        loseState()
    })

    it('is told as uncertain before and after the state is saved again, and status writes nothing', async () => {
        const before = [filesIn(ours.data), ours.snapshot()]
        expect(await edits()).toEqual({[at]: true})
        expect([filesIn(ours.data), ours.snapshot()]).toEqual(before)
        await library.finishPending()
        expect(await edits()).toEqual({[at]: true})
        expect((await library.status()).pending).toBe(false)
        expect(ours.read(at)).toBe(content)
    })

    it('is recorded only after a question, which records of other files do not ask', async () => {
        ours.write('Drums/snare 2.wav', 'another')
        const plan = await library.plan(recordOf(at))
        expect(plan).toMatchObject({needsConfirmation: true, uncertain: [at]})
        expect(await library.plan(recordOf('Drums/snare 2.wav'))).toMatchObject({needsConfirmation: false, uncertain: []})
        expect(await library.plan(RECORD)).toMatchObject({needsConfirmation: true, uncertain: [at]})
        const {change} = await library.apply(plan)
        expect((await library.show(change)).deltas).toHaveLength(1)
        expect(await edits()).toEqual({})
    })

    it.each([false, true])('becomes a sample of its own once it has another name (state saved before: %s)', async isSaved => {
        if (isSaved) {
            await library.finishPending()
        }
        fs.renameSync(path.join(ours.folder, at), path.join(ours.folder, 'mine.wav'))
        const plan = await library.plan(recordOf('mine.wav'))
        expect(plan).toMatchObject({needsConfirmation: false, uncertain: []})
        await library.apply(plan)
        const {scan: {edited, unknown}} = await library.status()
        if (edited.length + unknown.length > 0) {
            await carryOut(library, RECORD)
        }
        await pull(theirs, ours)
        await expectBoth([ours, theirs], isSaved ? filesIfSaved : files)
    })
})

describe('how long an edit is uncertain', () => {
    beforeEach(async () => {
        ours.write(KICK, 'mine')
        loseState()
        await library.finishPending()
        expect(await edits()).toEqual({[KICK]: true})
    })

    it('through other changes, a merge that moves its sample, and a second loss', async () => {
        await carryOut(library, move('Bass', 'Low'))
        expect(await edits()).toEqual({[KICK]: true})
        await carryOut(other, move('Drums', 'Kit'))
        await pull(ours, theirs)
        expect(await edits()).toEqual({'Kit/kick.wav': true})
        ours.write('Kit/kick.wav', 'mine, once more')
        expect(await edits()).toEqual({'Kit/kick.wav': true})
        loseState()
        expect(await edits()).toEqual({'Kit/kick.wav': true})
        await library.finishPending()
        expect(await edits()).toEqual({'Kit/kick.wav': true})
    })

    it('until it is recorded', async () => {
        await carryOut(library, RECORD)
        ours.write(KICK, 'mine 2')
        expect(await edits()).toEqual({[KICK]: false})
        expect(await library.plan(RECORD)).toMatchObject({needsConfirmation: false, uncertain: []})
    })

    it('until it is recorded, also if that is stopped before the folder has followed', async () => {
        await stopped(carryOut(await ours.open(stoppingAt('committed')), RECORD))
        await library.finishPending()
        ours.write(KICK, 'mine 2')
        expect(await edits()).toEqual({[KICK]: false})
    })

    it('until it is taken back', async () => {
        ours.write(KICK, 'kick')
        expect(await edits()).toEqual({})
        await carryOut(library, move('Bass', 'Low'))
        ours.write(KICK, 'mine 2')
        expect(await edits()).toEqual({[KICK]: false})
    })

    it('until it is gone', async () => {
        ours.remove(KICK)
        expect(await edits()).toEqual({})
        await carryOut(library, move('Bass', 'Low'))
        expect(ours.read(KICK)).toBe('kick')
        ours.write(KICK, 'mine 2')
        expect(await edits()).toEqual({[KICK]: false})
    })
})

describe.each([
    ['was recorded here', async () => edit(ours, KICK, 'kick 2')],
    ['came by a merge', async () => {
        await edit(theirs, KICK, 'kick 2')
        return pull(ours, theirs)
    }],
])('an edit that is taken back to a second version, which %s,', (_, happen) => {
    beforeEach(async () => {
        await happen()
        // So that no notes of the last change tell of the file.
        await edit(ours, 'Bass/sub.wav', 'sub 2')
        ours.write(KICK, 'mine')
        loseState()
        await library.finishPending()
        expect(await edits()).toEqual({[KICK]: true})
        ours.write(KICK, 'kick 2')
    })

    it('is none any more, and status writes nothing', async () => {
        const before = filesIn(ours.data)
        expect(await library.status()).toMatchObject({waiting: [], scan: {edited: [], unknown: [], missing: []}})
        expect(filesIn(ours.data)).toEqual(before)
        expect(await library.check()).toMatchObject({edited: [], waiting: []})
    })

    it('is not recorded, and what is edited then is certain', async () => {
        for (const operation of [RECORD, recordOf(KICK)]) {
            await expect(library.plan(operation)).rejects.toMatchObject({code: 'NOTHING_TO_DO'})
        }
        ours.write(KICK, 'mine 2')
        expect(await edits()).toEqual({[KICK]: false})
        await carryOut(library, RECORD)
        expect(ours.snapshot()).toEqual({...FILES, 'Bass/sub.wav': 'sub 2', [KICK]: 'mine 2'})
    })

    it('is deleted with its sample', async () => {
        await carryOut(library, {kind: 'delete', path: KICK})
        expect(ours.has(KICK)).toBe(false)
        expect(await library.status()).toMatchObject({waiting: [], scan: {edited: [], unknown: []}})
    })

    it('follows the next version that a merge brings', async () => {
        await pull(theirs, ours)
        await edit(theirs, KICK, 'kick 3')
        await pull(ours, theirs)
        await expectBoth([ours, theirs], {...FILES, 'Bass/sub.wav': 'sub 2', [KICK]: 'kick 3'})
    })
})

it('what was found by its content is certain, and so are later edits of it', async () => {
    ours.write(KICK, 'mine')
    loseState()
    await library.finishPending()
    ours.write('Drums/snare.wav', 'snare 2')
    expect(await edits()).toEqual({[KICK]: true, 'Drums/snare.wav': false})
    expect(await library.plan(recordOf('Drums/snare.wav'))).toMatchObject({needsConfirmation: false, uncertain: []})
})

it('an edit that the notes of the last change tell of is certain', async () => {
    await carryOut(library, move('Drums', 'Kit'))
    ours.write('Kit/kick.wav', 'mine')
    loseState()
    expect(await edits()).toEqual({'Kit/kick.wav': false})
})

it('a file that is still being written does not have the rest ask', async () => {
    ours.write(KICK, 'mine')
    fs.utimesSync(path.join(ours.folder, KICK), new Date(), new Date())
    loseState()
    ours.write('new.wav', 'new')
    const plan = await library.plan(RECORD)
    expect(plan).toMatchObject({needsConfirmation: false, uncertain: [], skipped: [{path: KICK, reason: 'still-changing'}]})
})

it('stays uncertain when a merge that moves its sample is killed at any moment, also if the state is lost again', async () => {
    const id = await idAt(KICK)
    ours.write(KICK, 'mine')
    loseState()
    await library.finishPending()
    await edit(theirs, 'Drums/snare.wav', 'snare 2')
    await carryOut(other, move('Drums', 'Kit'))
    await stopped(pull(ours, theirs, stoppingAt('committed')))
    let count = 0
    for (let isKilled = true; isKilled; count++) {
        for (const isLost of [false, true]) {
            const copy = createTwin(ours)
            try {
                const again = await copy.open()
                isKilled = await runAndKill({left: count + 1, afterwards: count % 2 === 0, only: ['rename', 'link', 'unlink']},
                    () => again.finishPending())
                if (isLost) {
                    fs.rmSync(stateOf(copy), {force: true})
                }
                await again.finishPending()
                const {pending, scan} = await again.status()
                expect({count, isLost, pending, edited: scan.edited}).toEqual({count, isLost, pending: false, edited: [
                    {path: 'Kit/kick.wav', base: expect.objectContaining({id, uncertain: true})}]})
            } finally {
                copy.cleanUp()
            }
        }
    }
    expect(count).toBeGreaterThan(5)
}, 120_000)

it('a second file of a sample is still told of, though it holds what the sample has now', async () => {
    const [record] = (await library.list()).filter(({path: name}) => name === KICK)
    ours.write('second.wav', 'kick')
    const entry = {id: record.id, hash: '0'.repeat(64), size: 9, mtimeMs: 0}
    const records = new Map([[record.id, record]])
    const withBoth = {applied: null, entries: new Map([['second.wav', entry], [KICK, entry]])}
    const {entries} = await withCurrentFiles(ours.folder, withBoth, records)
    expect(entries.get('second.wav')).toBe(entry)
    expect(entries.get(KICK)).toMatchObject({id: record.id, hash: record.content.hash})
    // Where it is the only one, it is the sample's own, and goes where the sample belongs.
    ours.remove(KICK)
    expect((await withCurrentFiles(ours.folder, withBoth, records)).entries.get('second.wav'))
        .toMatchObject({id: record.id, hash: record.content.hash})
})
