/** What `hold` and `release` refuse, what they leave alone, and what is left when they are stopped. */
import fs from "node:fs"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {BASS, FILES, hold, holdOnly, parted, release, RELEASED_DRUMS, storeOf} from "./holding-lab"
import {forget} from "./import-lab"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, refusal, stoppingAt, stopped} from "./library-lab"
import {CLEAN, createTwin, noteOf, pull, stateOf} from "./twin-lab"

let lab: LibraryLab
let library: SampleLibrary
beforeEach(async () => {
    lab = createLibraryLab()
    library = await lab.init(FILES)
})
afterEach(() => lab.cleanUp())

/** Nothing at all may be done by a refusal. */
async function refusedWith(operation: Operation): Promise<{code: string; message: string; details: readonly string[]}> {
    const [files, {head}] = [lab.snapshot(), await library.status()]
    const {code, message, details} = await refusal(library.plan(operation))
    expect(lab.snapshot()).toEqual(files)
    expect((await library.status()).head).toBe(head)
    return {code, message, details}
}

it('release is refused with an unrecorded edit below, naming it, and nothing is recorded', async () => {
    lab.write('Drums/kick.wav', 'mine')
    for (const operation of [release('Drums'), release(''), holdOnly('Bass')]) {
        expect(await refusedWith(operation)).toMatchObject({code: 'UNRECORDED_EDITS', details: ['Drums/kick.wav']})
    }
    expect(await library.holding()).toEqual([])
    // An edit elsewhere is in nobody's way.
    await carryOut(library, release('Bass'))
    expect(lab.snapshot()).toEqual({'Drums/kick.wav': 'mine', 'Drums/snare.wav': 'snare'})
})

it.each(['mine, and longer', 'KICK'])('an edit made between plan and apply stays in the folder and is told as kept: %s', async content => {
    const plan = await library.plan(release('Drums'))
    if (content.length === 4) {
        lab.editSecretly('Drums/kick.wav', content)
    } else {
        lab.write('Drums/kick.wav', content)
    }
    expect(await library.apply(plan)).toMatchObject({kept: ['Drums/kick.wav'], missing: []})
    const files = {...BASS, 'Drums/kick.wav': content}
    expect(lab.snapshot()).toEqual(files)
    expect(await library.status()).toMatchObject({waiting: [], lastCopies: [], scan: {...CLEAN, edited: [{path: 'Drums/kick.wav'}]}})
    expect(await library.finishPending()).toMatchObject({kept: ['Drums/kick.wav']})
    expect(lab.snapshot()).toEqual(files)

    const record = await library.plan({kind: 'record'})
    expect(record.here).toEqual({leaving: 1, arriving: 0})
    await library.apply(record)
    expect(lab.snapshot()).toEqual(BASS)
    expect(lab.isStored(content)).toBe(true)
    expect(await listed(library)).toEqual(hashes({...FILES, 'Drums/kick.wav': content}))
})

it('files of other programs and new files stay, and so does the folder that they are in', async () => {
    const own = {'Drums/kick.wav.asd': 'of Live', 'Drums/New/idea.wav': 'idea'}
    Object.entries(own).forEach(([name, content]) => lab.write(name, content))
    expect(await carryOut(library, release('Drums'))).toMatchObject({kept: []})
    expect(lab.snapshot()).toEqual({...BASS, ...own})
    expect(await library.status()).toMatchObject({waiting: [], scan: {...CLEAN, unknown: ['Drums/New/idea.wav']}})
})

it('a file whose stored audio is lost stays, as it may be the only copy', async () => {
    forget(lab, 'kick')
    expect(await carryOut(library, release('Drums'))).toMatchObject({kept: ['Drums/kick.wav']})
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/kick.wav': 'kick'})
    expect(await library.status()).toMatchObject({waiting: [], lastCopies: ['Drums/kick.wav'], sharing: {missing: []}})
})

const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']

describe.each(STEPS)('killed at %s', step => {
    const isEarly = step === 'stored' || step === 'noted'
    it.each([['release', release('Drums')], ['hold', hold('Drums')]])('a %s, and run again: folder and state are right', async (name, operation) => {
        const isHold = name === 'hold'
        const [before, after] = isHold ? [BASS, FILES] : [FILES, BASS]
        if (isHold) {
            await carryOut(library, release('Drums'))
        }
        const {length} = await library.log()
        await stopped(carryOut(await lab.open(stoppingAt(step)), operation))
        const again = await lab.open()
        const isPending = step === 'committed' || step === 'projected'
        expect((await again.status()).pending).toBe(isPending)
        const finished = await again.finishPending()
        expect(finished).toEqual(isPending
            ? {change: (await again.log())[0].id, affected: 2, skipped: [], kept: [], missing: []} : null)
        expect(lab.snapshot()).toEqual(isEarly ? before : after)
        if (isEarly) {
            await carryOut(again, operation)
        } else {
            expect((await refusal(again.plan(operation))).code).toBe('NOTHING_TO_DO')
        }
        expect(lab.snapshot()).toEqual(after)
        expect(await again.holding()).toEqual(isHold ? [] : RELEASED_DRUMS)
        expect(await again.log()).toHaveLength(length + 1)
        expect(await again.status()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
    })

    it('a record of a new file in a released folder, and finished: the file is stored and leaves', async () => {
        await carryOut(library, release('Drums'))
        lab.write('Drums/ride.wav', 'ride')
        await stopped(carryOut(await lab.open(stoppingAt(step)), {kind: 'record'}))
        await library.finishPending()
        expect(lab.snapshot()).toEqual(isEarly ? {...BASS, 'Drums/ride.wav': 'ride'} : BASS)
        expect(lab.isStored('ride')).toBe(true)
        expect(await library.status()).toMatchObject({waiting: [], scan: {...CLEAN, unknown: isEarly ? ['Drums/ride.wav'] : []}})
    })
})

it('the state file lost with a part released: nothing comes back and nothing is taken for an edit', async () => {
    await carryOut(library, release('Drums'))
    fs.rmSync(stateOf(lab))
    lab.write('Drums/kick.wav', 'a file of the owner')
    const files = {...BASS, 'Drums/kick.wav': 'a file of the owner'}
    expect(await library.status()).toMatchObject({waiting: [], scan: {...CLEAN, unknown: ['Drums/kick.wav']}})
    await library.finishPending()
    expect(lab.snapshot()).toEqual(files)
    expect(await library.status()).toMatchObject({pending: false, waiting: [], lastCopies: [], scan: {...CLEAN, unknown: ['Drums/kick.wav']}})
    lab.remove('Drums/kick.wav')
    expect(await library.finishPending()).toBeNull()
    expect(lab.snapshot()).toEqual(BASS)
})

it('the state file lost while a release or a hold is not finished: the folder follows all the same', async () => {
    await stopped(carryOut(await lab.open(stoppingAt('committed')), release('Drums')))
    fs.rmSync(stateOf(lab))
    lab.write('Drums/snare.wav', 'my snare')
    expect(fs.existsSync(noteOf(lab))).toBe(true)
    expect(await library.finishPending()).toMatchObject({kept: ['Drums/snare.wav']})
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/snare.wav': 'my snare'})
    fs.rmSync(`${lab.folder}/Drums/snare.wav`)

    // A file of the owner's where the folder had no sample then is no edit of the one that comes.
    lab.write('Drums/kick.wav', 'a file of the owner')
    await stopped(carryOut(await lab.open(stoppingAt('committed')), hold('Drums')))
    fs.rmSync(stateOf(lab))
    await library.finishPending()
    expect(lab.snapshot()).toEqual({...FILES, 'Drums/kick.wav': 'a file of the owner'})
    expect((await library.status()).scan).toMatchObject({edited: [], unknown: ['Drums/kick.wav']})
})

it('hold and release on an archive are refused, and so is machine --archive with rules; both name what to type', async () => {
    const plan = await library.plan(release('Drums'))
    await library.setArchive(true)
    for (const operation of [release('Drums'), hold('Drums'), holdOnly('Drums')]) {
        expect(await refusedWith(operation)).toMatchObject({
            code: 'ARCHIVE_HOLDS_ALL', message: expect.stringContaining('sample-library machine --no-archive'),
        })
    }
    // Also if the machine has become one since the plan was made.
    expect(await refusal(library.apply(plan))).toMatchObject({code: 'ARCHIVE_HOLDS_ALL'})
    expect(await library.holding()).toEqual([])
    await library.setArchive(false)

    await carryOut(library, release('Drums'))
    expect(await refusal(library.setArchive(true))).toMatchObject({
        code: 'ARCHIVE_HOLDS_ALL', message: expect.stringContaining(`sample-library hold '${lab.folder}'`),
    })
    expect((await library.machine()).archive).toBe(false)
    // Nothing is wrong with taking away a role that it does not have.
    await library.setArchive(false)
    await carryOut(library, hold(''))
    await library.setArchive(true)
    expect((await library.machine()).archive).toBe(true)
})

it('undo of a hold or release is refused and names the command that reverses it', async () => {
    const {change: released} = await carryOut(library, release('Drums'))
    expect(await refusedWith({kind: 'undo', change: released})).toMatchObject({
        code: 'NOTHING_TO_DO', message: expect.stringMatching(new RegExp(`type: sample-library hold '${lab.folder}/Drums'$`)),
    })
    // By the name that the folder has now.
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    expect((await refusedWith({kind: 'undo', change: released, path: 'Kit'})).message).toMatch(/type: sample-library hold '[^']*\/Kit'$/)

    // It takes two commands to be where it was, as releasing it again takes all in it along.
    await carryOut(library, {kind: 'move', from: 'Kit/kick.wav', to: 'Kit/Best/kick.wav'})
    await carryOut(library, hold('Kit/Best'))
    const {change: held} = await carryOut(library, hold('Kit'))
    expect((await refusedWith({kind: 'undo', change: held})).message)
        .toMatch(/type: sample-library release '[^']*\/Kit', and then: sample-library hold '[^']*\/Kit\/Best'$/)
    const {change: only} = await carryOut(library, holdOnly('Bass'))
    expect((await refusedWith({kind: 'undo', change: only})).message).toContain(`type: sample-library hold '${lab.folder}'`)
    // Reversed already.
    await carryOut(library, hold(''))
    expect((await refusedWith({kind: 'undo', change: only})).message).toContain('there is nothing left to reverse')
    expect(await refusal(library.plan({kind: 'redo', change: only}))).toMatchObject({code: 'NOT_FOUND'})
})

it('a released folder that lost its samples can be held again, and the undo of the release names just that', async () => {
    const {change} = await carryOut(library, release('Drums'))
    await carryOut(library, {kind: 'delete', path: 'Drums'})
    expect((await refusedWith({kind: 'undo', change})).message).toMatch(/type: sample-library hold '[^']*\/Drums'$/)
    // Nothing is there to be released, and other folders are as unknown as before.
    expect(await refusedWith(release('Drums'))).toMatchObject({code: 'NOTHING_TO_DO'})
    expect(await refusedWith(hold('Drums/Old'))).toMatchObject({code: 'NOT_FOUND'})
    const plan = await library.plan(hold('drums'))
    expect(plan).toMatchObject({here: {leaving: 0, arriving: 0}, meta: {summary: 'Hold Drums (0 samples)'}})
    expect(await library.apply(plan)).toMatchObject({affected: 0})
    expect(await library.holding()).toEqual([])
    await carryOut(library, {kind: 'add', sources: [lab.writeOutside('new.wav', 'new')], into: 'Drums'})
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/new.wav': 'new'})
})

it('a folder above a rule can be named too, and a rule at a folder without samples can be released with it', async () => {
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kits/Old/Drums'})
    await carryOut(library, release('Kits/Old/Drums'))
    await carryOut(library, {kind: 'delete', path: 'Kits'})
    await carryOut(library, release('KITS'))
    // As the rule has it, as no sample is there to tell.
    expect(await library.holding()).toEqual([{folder: 'Kits', held: false}])
    await carryOut(library, hold('Kits'))
    expect(await library.holding()).toEqual([])
})

it('the undo of a hold of a folder that lost its samples says so, and names no command that would be refused', async () => {
    await carryOut(library, release('Drums'))
    const {change} = await carryOut(library, hold('Drums'))
    await carryOut(library, {kind: 'delete', path: 'Drums'})
    const {message} = await refusedWith({kind: 'undo', change})
    expect(message).toContain('"Drums"')
    expect(message).toContain('has no samples now')
    expect(message).not.toMatch(/type: |held or released again/)
})

it('a command with a name that cannot be printed is told of in a whole sentence', async () => {
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Bell\u0007'})
    const {change} = await carryOut(library, release('Bell\u0007'))
    for (const operation of [{kind: 'undo', change} as const, release('Bell\u0007/kick.wav')]) {
        expect((await refusedWith(operation)).message)
            .toMatch(/\. The command to type instead cannot be shown, as a name in it has a character that cannot be printed$/)
    }
})

it('undo of what another machine released says where to type the command', async () => {
    const twin = createTwin(lab)
    try {
        const {change} = await carryOut(await twin.open(), release('Drums'))
        await pull(lab, twin)
        const {message} = await refusedWith({kind: 'undo', change})
        expect(message).toContain('"laptop"')
        expect(message).toMatch(/there, in its library folder: sample-library hold 'Drums'$/)
        expect(await library.holding()).toEqual([])
    } finally {
        twin.cleanUp()
    }
})

it('release of a single sample is refused and names its folder; of a folder that the library does not have too', async () => {
    lab.write('top.wav', 'top')
    await carryOut(library, {kind: 'record'})
    for (const [operation, command] of [
        [release('Drums/kick.wav'), `sample-library release '${lab.folder}/Drums'`],
        [release('Bass', 'drums/KICK.wav', 'Drums/snare.wav'), `sample-library release '${lab.folder}/Bass' '${lab.folder}/Drums'`],
        [holdOnly('Drums/kick.wav'), `sample-library hold --only '${lab.folder}/Drums'`],
        [release('top.wav'), `sample-library release '${lab.folder}'`],
    ] as const) {
        const {code, message} = await refusedWith(operation)
        expect([code, message.endsWith(`: ${command}`), message]).toEqual(['BAD_PATH', true, message])
    }
    await carryOut(library, {kind: 'delete', path: 'Bass'})
    for (const operation of [release('Hats'), hold('Hats'), holdOnly('Drums', 'Hats'), release('Drum')]) {
        expect((await refusedWith(operation)).code).toBe('NOT_FOUND')
    }
    // A folder is no longer there when everything in it is deleted.
    expect(await refusedWith(release('Bass'))).toMatchObject({code: 'NOT_FOUND', details: ['Bass']})
    expect((await refusedWith(release('../Drums'))).code).toBe('BAD_PATH')
    expect((await refusedWith(holdOnly())).code).toBe('BAD_PATH')
})

it('release of what is released already is NOTHING_TO_DO', async () => {
    expect(await refusedWith(hold('Drums'))).toMatchObject({code: 'NOTHING_TO_DO'})
    await carryOut(library, release('Drums'))
    for (const operation of [release('Drums'), release('DRUMS'), hold('Bass')]) {
        expect(await refusedWith(operation)).toMatchObject({code: 'NOTHING_TO_DO'})
    }
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    expect(await refusedWith(release('Kit'))).toMatchObject({code: 'NOTHING_TO_DO'})
    expect(await library.log()).toHaveLength(4)
})

it('folders are named as the library has them, however they were typed', async () => {
    await carryOut(library, release('dRUMS'))
    expect(await library.holding()).toEqual(RELEASED_DRUMS)
    expect((await library.log())[0].summary).toBe('Release Drums (2 samples)')
})

it('asks above 100 samples, however few folders are named', async () => {
    Array.from({length: 101}, (_, n) => lab.write(`Many/${n}.wav`, `n${n}`))
    await carryOut(library, {kind: 'record'})
    const stored = storeOf(lab)
    const plan = await library.plan(release('Many'))
    expect(plan).toMatchObject({needsConfirmation: true, here: {leaving: 101, arriving: 0}})
    await library.apply(plan)
    expect(await library.plan(hold('Many'))).toMatchObject({needsConfirmation: true, here: {leaving: 0, arriving: 101}})
    expect(await library.plan(release('Bass'))).toMatchObject({needsConfirmation: false})
    expect(storeOf(lab)).toEqual(stored)
    expect((await parted(library)).away).toHaveLength(101)
})
