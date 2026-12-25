/** Recording is about exactly the files it was given, not about others that happen to hold the same audio. */
import fs from "node:fs"
import path from "node:path"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {carryOut, createLibraryLab, LibraryLab, refusal, stoppingAt} from "./library-lab"
import {hashOf} from "./sample-folder"

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
const RECORD_A: Operation = {kind: 'record', paths: ['a.wav']}

const editedIn = async (library: SampleLibrary): Promise<string[]> =>
    (await library.status()).scan.edited.map(edit => edit.path)
const note = (): string => path.join(lab.data, 'recorded-files')

/** Two samples overwritten with the same new audio, of which only the first is recorded. */
async function sameEditTwice(): Promise<SampleLibrary> {
    const library = await lab.init({'a.wav': 'one', 'b.wav': 'two'})
    lab.write('a.wav', 'same')
    lab.write('b.wav', 'same')
    return library
}

/** An edit made from a version that was undone, so that recording it makes a copy. */
async function staleEdit(library: SampleLibrary): Promise<void> {
    lab.write('a.wav', 'one 2')
    const {change} = await carryOut(library, {kind: 'record'})
    lab.write('a.wav', 'mine')
    await carryOut(library, {kind: 'undo', change})
}

test('an identical edit of another sample stays, and is still unrecorded', async () => {
    const library = await sameEditTwice()
    expect(await carryOut(library, RECORD_A)).toMatchObject({affected: 1, kept: []})
    expect(lab.snapshot()).toEqual({'a.wav': 'same', 'b.wav': 'same'})
    expect(await editedIn(library)).toEqual(['b.wav'])
    expect(fs.existsSync(note())).toBe(false)
})

test.each(STEPS)('so it does when recording is stopped at %s', async step => {
    await sameEditTwice()
    await expect(carryOut(await lab.open(stoppingAt(step)), RECORD_A)).rejects.toThrow('stop')
    const library = await lab.open()
    await library.finishPending()
    expect(lab.snapshot()).toEqual({'a.wav': 'same', 'b.wav': 'same'})
    const isRecorded = step !== 'stored' && step !== 'noted'
    expect(await editedIn(library)).toEqual(isRecorded ? ['b.wav'] : ['a.wav', 'b.wav'])
    expect(fs.existsSync(note())).toBe(false)
})

test.each(STEPS)('an edited copy recorded and stopped at %s takes the place of its file only', async step => {
    const library = await lab.init({'a.wav': 'one', 'b.wav': 'two'})
    await staleEdit(library)
    lab.write('b.wav', 'mine')
    await expect(carryOut(await lab.open(stoppingAt(step)), RECORD_A)).rejects.toThrow('stop')
    await library.finishPending()
    const isRecorded = step !== 'stored' && step !== 'noted'
    expect(lab.snapshot()).toEqual(isRecorded
        ? {'a.wav': 'one', 'a (edited copy).wav': 'mine', 'b.wav': 'mine'} : {'a.wav': 'mine', 'b.wav': 'mine'})
    expect(await editedIn(library)).toEqual(isRecorded ? ['b.wav'] : ['a.wav', 'b.wav'])
})

test('a note left by a change that was never committed says nothing about a later change', async () => {
    const library = await lab.init({'a.wav': 'one', 'b.wav': 'two', 'c.wav': 'three'})
    await staleEdit(library)
    await expect(carryOut(await lab.open(stoppingAt('noted')), RECORD_A)).rejects.toThrow('stop')
    expect(fs.existsSync(note())).toBe(true)
    await expect(carryOut(await lab.open(stoppingAt('committed')), {kind: 'move', from: 'c.wav', to: 'd.wav'}))
        .rejects.toThrow('stop')
    await library.finishPending()
    expect(lab.snapshot()).toEqual({'a.wav': 'mine', 'b.wav': 'two', 'd.wav': 'three'})
    expect(await editedIn(library)).toEqual(['a.wav'])
})

test.each(['absent', 'damaged', 'of another change'])('with a note that is %s, the file counts as unrecorded', async how => {
    const library = await lab.init({'a.wav': 'one'})
    await staleEdit(library)
    await expect(carryOut(await lab.open(stoppingAt('committed')), RECORD_A)).rejects.toThrow('stop')
    if (how === 'absent') {
        fs.rmSync(note())
    } else {
        const text = fs.readFileSync(note(), 'utf8')
        const {head} = await library.status()
        fs.writeFileSync(note(), how === 'damaged' ? text.slice(0, -5) : text.replace(/"from":"[0-9a-f]+"/, `"from":"${head}"`))
    }
    expect(await library.finishPending()).toMatchObject({kept: ['a.wav']})
    expect(lab.snapshot()).toEqual({'a.wav': 'mine', 'a (edited copy).wav': 'mine'})
    expect(await editedIn(library)).toEqual(['a.wav'])
})

test.each(['at once', 'after an interruption'])(
    'an edit is recorded once while the current audio of its sample is lost (%s)', async when => {
        const library = await lab.init({'a.wav': 'one'})
        await staleEdit(library)
        const stored = path.join(lab.data, 'store', hashOf('one').slice(0, 2), hashOf('one'))
        fs.rmSync(stored)
        if (when === 'at once') {
            expect(await carryOut(library, {kind: 'record'})).toMatchObject({affected: 1, missing: ['a.wav']})
        } else {
            await expect(carryOut(await lab.open(stoppingAt('committed')), {kind: 'record'})).rejects.toThrow('stop')
            await library.finishPending()
        }
        expect(lab.snapshot()).toEqual({'a.wav': 'mine', 'a (edited copy).wav': 'mine'})
        expect(await refusal(library.plan({kind: 'record'}))).toMatchObject({code: 'NOTHING_TO_DO'})
        expect(await library.status()).toMatchObject({waiting: ['a.wav'], scan: {edited: []}})
        // Once the audio is back, it takes the place of the file, whose own audio is recorded.
        await carryOut(library, {kind: 'add', sources: [lab.writeOutside('good.wav', 'one')], into: ''})
        expect(lab.snapshot()).toEqual({'a.wav': 'one', 'a (edited copy).wav': 'mine', 'good.wav': 'one'})
    })
