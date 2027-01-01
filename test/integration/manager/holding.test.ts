/** Which folders a machine holds: what `hold` and `release` do to its folder, and what every other command makes of that. */
import fs from "node:fs"
import {serializeRules} from "@/manager/holding/rules-file"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation, Plan} from "@/manager/types"
import {BASS, FILES, hold, holdOnly, isThere, parted, release, RELEASED_DRUMS, storeOf} from "./holding-lab"
import {damage, forget} from "./import-lab"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, refusal, runner} from "./library-lab"
import {hashOf} from "./sample-folder"
import {CLEAN, createTwin, edit, journalOf, machineOf, pull} from "./twin-lab"

let lab: LibraryLab
let library: SampleLibrary
beforeEach(async () => {
    lab = createLibraryLab()
    library = await lab.init(FILES)
})
afterEach(() => lab.cleanUp())

/** Plans, compares what the plan says of this machine, and applies. */
async function carryOutAs(operation: Operation, here: Plan['here']): Promise<string> {
    const plan = await library.plan(operation)
    expect(plan.here).toEqual(here)
    const {change, kept, missing} = await library.apply(plan)
    expect({kept, missing}).toEqual({kept: [], missing: []})
    return change
}

/** The folder follows the journal and nothing is left to do. */
async function expectSettled(): Promise<void> {
    expect(await library.status()).toMatchObject({pending: false, waiting: [], lastCopies: [], inTheWay: [], scan: CLEAN, sharing: {missing: []}})
    expect(await library.finishPending()).toBeNull()
}

/** The text of this machine's rules in the journal, or null if there is none. */
async function rulesFile(): Promise<string | null> {
    const git = (...args: string[]): Promise<Buffer> => runner.run('git', [`--git-dir=${journalOf(lab)}`, ...args])
    const file = `holdings/${machineOf(lab)}`
    const names = (await git('ls-tree', '-r', '--name-only', 'main')).toString().split('\n')
    return names.includes(file) ? (await git('cat-file', 'blob', `main:${file}`)).toString() : null
}

it('release takes the files out of the folder, and nothing out of the store or the library', async () => {
    const [stored, {head}] = [storeOf(lab), await library.status()]
    expect(await library.holding()).toEqual([])
    const plan = await library.plan(release('Drums'))
    expect(plan).toMatchObject({
        expectedHead: head, deltas: [], ingests: [], skipped: [], here: {leaving: 2, arriving: 0}, needsConfirmation: false,
        meta: {kind: 'release', machine: machineOf(lab), summary: 'Release Drums (2 samples)'},
    })
    expect(lab.snapshot()).toEqual(FILES)

    const result = await library.apply(plan)
    expect(result).toMatchObject({affected: 2, kept: [], missing: [], skipped: []})
    expect(lab.snapshot()).toEqual(BASS)
    expect(isThere(lab, 'Drums')).toBe(false)
    expect(storeOf(lab)).toEqual(stored)
    expect(await listed(library)).toEqual(hashes(FILES))
    expect(await parted(library)).toEqual({here: ['Bass/sub.wav'], away: ['Drums/kick.wav', 'Drums/snare.wav']})
    expect((await library.find('KICK')).map(({path, held}) => [path, held])).toEqual([['Drums/kick.wav', false]])
    expect(await library.holding()).toEqual(RELEASED_DRUMS)
    expect(await rulesFile()).toBe(serializeRules(RELEASED_DRUMS))
    const [last, before] = await library.log()
    expect([last.id, last.kind, last.parents]).toEqual([result.change, 'release', [before.id]])
    expect((await library.status()).head).toBe(result.change)
    expect((await library.show(result.change)).deltas).toEqual([])
    await expectSettled()
})

it('status: nothing is missing or waiting, and notHeld has the count and the bytes', async () => {
    expect(await library.status()).toMatchObject({samples: 3, bytes: 12, notHeld: {samples: 0, bytes: 0}})
    await carryOut(library, release('Drums'))
    expect(await library.status()).toMatchObject({samples: 3, bytes: 12, notHeld: {samples: 2, bytes: 9}})
    await expectSettled()
    forget(lab, 'kick', 'snare')
    await expectSettled()
})

it('check on it is ok, also once the store lacks that audio', async () => {
    await edit(lab, 'Drums/kick.wav', 'kick 2')
    await carryOut(library, release('Drums'))
    const fine = {ok: true, missing: [], oldVersions: [], damaged: [], affected: [], edited: [], absent: [], waiting: [], lastCopies: [], mismatched: []}
    expect(await library.check()).toMatchObject(fine)
    forget(lab, 'kick', 'kick 2', 'snare')
    expect(await library.check()).toMatchObject(fine)
    forget(lab, 'sub')
    expect(await library.check()).toMatchObject({...fine, ok: false, missing: [hashOf('sub')], affected: ['Bass/sub.wav']})
})

it('audio that a held sample shares with a released one is still missing if the store lacks it', async () => {
    await carryOut(library, {kind: 'add', sources: [lab.writeOutside('low.wav', 'kick')], into: 'Bass'})
    await carryOut(library, release('Drums'))
    forget(lab, 'kick')
    expect(await library.check()).toMatchObject({ok: false, missing: [hashOf('kick')], affected: ['Bass/low.wav']})
})

it('hold puts the files back from the store', async () => {
    await carryOut(library, release('Drums'))
    await carryOutAs(hold('Drums'), {leaving: 0, arriving: 2})
    expect(lab.snapshot()).toEqual(FILES)
    expect(await library.holding()).toEqual([])
    expect(await rulesFile()).toBeNull()
    expect((await library.log())[0]).toMatchObject({kind: 'hold', summary: 'Hold Drums (2 samples)'})
    await expectSettled()
})

it('hold needs no audio here: what the store lacks is told as missing', async () => {
    await carryOut(library, release('Drums'))
    forget(lab, 'kick')
    expect(await carryOut(library, hold('Drums'))).toMatchObject({affected: 2, kept: [], missing: ['Drums/kick.wav']})
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/snare.wav': 'snare'})
    expect(await library.status()).toMatchObject({waiting: ['Drums/kick.wav'], notHeld: {samples: 0}, sharing: {missing: ['Drums/kick.wav']}})
})

it('hold of nothing but some folders lets go of all others, and of the whole library takes everything back', async () => {
    const plan = await library.plan(holdOnly('Bass'))
    expect(plan).toMatchObject({here: {leaving: 2, arriving: 0}, meta: {kind: 'hold', summary: 'Hold only Bass (2 samples)'}})
    await library.apply(plan)
    expect(lab.snapshot()).toEqual(BASS)
    expect(await library.holding()).toEqual([{folder: '', held: false}, {folder: 'Bass', held: true}])
    await carryOutAs(holdOnly('Drums'), {leaving: 1, arriving: 2})
    expect(lab.snapshot()).toEqual({'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare'})
    await carryOutAs(hold(''), {leaving: 0, arriving: 1})
    expect(lab.snapshot()).toEqual(FILES)
    expect(await library.holding()).toEqual([])
})

it('a sample moved into a released folder leaves, and one moved out of it arrives; the plan of the mv says so', async () => {
    await carryOut(library, release('Drums'))
    await carryOutAs({kind: 'move', from: 'Bass/sub.wav', to: 'Drums/sub.wav'}, {leaving: 1, arriving: 0})
    expect(lab.snapshot()).toEqual({})
    const change = await carryOutAs({kind: 'move', from: 'Drums/kick.wav', to: 'Kicks/kick.wav'}, {leaving: 0, arriving: 1})
    expect(lab.snapshot()).toEqual({'Kicks/kick.wav': 'kick'})
    expect(await parted(library)).toEqual({here: ['Kicks/kick.wav'], away: ['Drums/snare.wav', 'Drums/sub.wav']})
    await expectSettled()
    await carryOutAs({kind: 'undo', change}, {leaving: 1, arriving: 0})
    expect(lab.snapshot()).toEqual({})
    await expectSettled()
})

it('every plan counts what leaves this folder, and what begins to belong here', async () => {
    const add = await carryOutAs({kind: 'add', sources: [lab.writeOutside('new.wav', 'new')], into: 'Bass'}, {leaving: 0, arriving: 1})
    await carryOutAs({kind: 'undo', change: add}, {leaving: 1, arriving: 0})
    await carryOutAs({kind: 'redo', change: add}, {leaving: 0, arriving: 1})
    await carryOut(library, release('Drums'))
    const gone = await carryOutAs({kind: 'delete', path: 'Drums'}, {leaving: 0, arriving: 0})
    await carryOutAs({kind: 'undo', change: gone}, {leaving: 0, arriving: 0})
    lab.remove('Bass/new.wav')
    expect((await library.plan({kind: 'delete', path: 'Bass'})).here).toEqual({leaving: 1, arriving: 0})
    expect(lab.snapshot()).toEqual(BASS)
})

it('a sample added to a released folder is recorded and stored, and its file is not in the folder; the plan says so', async () => {
    await carryOut(library, release('Drums'))
    await carryOutAs({kind: 'add', sources: [lab.writeOutside('hat.wav', 'hat')], into: 'Drums'}, {leaving: 0, arriving: 0})
    expect(lab.isStored('hat')).toBe(true)
    expect(lab.snapshot()).toEqual(BASS)
    expect(await listed(library)).toEqual(hashes({...FILES, 'Drums/hat.wav': 'hat'}))
    await expectSettled()
    // The same for a file of the owner's that is there already, beside one that stays.
    lab.write('Drums/ride.wav', 'ride')
    lab.write('Bass/low.wav', 'low')
    await carryOutAs({kind: 'record'}, {leaving: 1, arriving: 1})
    expect([lab.isStored('ride'), lab.isStored('low')]).toEqual([true, true])
    expect(lab.snapshot()).toEqual({...BASS, 'Bass/low.wav': 'low'})
    expect(isThere(lab, 'Drums')).toBe(false)
    expect(await parted(library)).toMatchObject({here: ['Bass/low.wav', 'Bass/sub.wav']})
    await expectSettled()
})

it('a new file at the path of a sample that is not held cannot be recorded, and status does not say that the sample will be put there', async () => {
    await carryOut(library, release('Drums'))
    lab.write('Drums/kick.wav', 'mine')
    const status = await library.status()
    expect(status).toMatchObject({waiting: [], scan: {...CLEAN, unknown: ['Drums/kick.wav']}})
    expect(status.inTheWay).toEqual([{path: 'Drums/kick.wav', samples: ['Drums/kick.wav'], notHeld: true}])
    const plan = await library.plan({kind: 'record'})
    expect(plan).toMatchObject({ingests: [], skipped: [{path: 'Drums/kick.wav', reason: 'sample-not-held'}], here: {leaving: 0, arriving: 0}})
    const refused = await refusal(library.plan({kind: 'record', paths: ['Drums/kick.wav']}))
    expect(refused).toMatchObject({code: 'PATH_TAKEN', details: ['Drums/kick.wav']})
    expect(refused.message).toContain('which this machine does not hold')
    expect(refused.message).not.toContain('in its place')
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/kick.wav': 'mine'})
    // Held again, the sample waits for its place as on any machine.
    expect(await carryOut(library, hold('Drums'))).toMatchObject({kept: ['Drums/kick.wav']})
    expect(lab.snapshot()).toEqual({...FILES, 'Drums/kick.wav': 'mine'})
    expect((await library.status()).inTheWay).toEqual([{path: 'Drums/kick.wav', samples: ['Drums/kick.wav']}])
})

it('a file that is just the sample which is not held there is told apart, and is taken for it once the folder is held', async () => {
    await carryOut(library, release('Drums'))
    lab.write('Drums/kick.wav', 'kick')
    lab.write('Drums/snare.wav', 'SNARE')
    const [kick, snare] = [{path: 'Drums/kick.wav', samples: ['Drums/kick.wav'], notHeld: true}, {path: 'Drums/snare.wav', samples: ['Drums/snare.wav'], notHeld: true}]
    expect((await library.status()).inTheWay).toEqual([{...kick, sameAudio: 'stored'}, snare])
    // Only the size of this one is right.
    damage(lab, 'kick')
    expect((await library.status()).inTheWay).toEqual([{...kick, sameAudio: 'not sound'}, snare])
    forget(lab, 'kick')
    expect((await library.status()).inTheWay).toEqual([{...kick, sameAudio: 'not sound'}, snare])
    lab.remove('Drums/snare.wav')
    expect(await carryOut(library, hold('Drums'))).toMatchObject({kept: [], missing: []})
    expect(lab.snapshot()).toEqual(FILES)
    expect(await library.status()).toMatchObject({inTheWay: [], waiting: [], scan: CLEAN})
})

it('status reads no file but those in the way of what is not held, and of these only such as have the right size', async () => {
    await carryOut(library, release('Drums'))
    lab.write('Drums/kick.wav', 'kick')
    lab.write('Drums/snare.wav', 'another snare')
    lab.write('Bass/new.wav', 'new')
    const spy = jest.spyOn(fs, 'createReadStream')
    try {
        await library.status()
        const read = spy.mock.calls.map(([file]) => String(file)).filter(file => file.startsWith(`${lab.folder}/`))
        expect(read).toEqual([`${lab.folder}/Drums/kick.wav`])
    } finally {
        spy.mockRestore()
    }
})

it('moving a released folder keeps it released, and so does the undo of that', async () => {
    await carryOut(library, release('Drums'))
    const change = await carryOutAs({kind: 'move', from: 'Drums', to: 'Old/Kit'}, {leaving: 0, arriving: 0})
    expect(await library.holding()).toEqual([{folder: 'Old/Kit', held: false}])
    expect(lab.snapshot()).toEqual(BASS)
    // A new folder with the old name is another one.
    await carryOutAs({kind: 'add', sources: [lab.writeOutside('tom.wav', 'tom')], into: 'Drums'}, {leaving: 0, arriving: 1})
    await carryOutAs({kind: 'delete', path: 'Drums'}, {leaving: 1, arriving: 0})
    await carryOutAs({kind: 'undo', change}, {leaving: 0, arriving: 0})
    expect(await library.holding()).toEqual(RELEASED_DRUMS)
    await carryOutAs({kind: 'redo', change}, {leaving: 0, arriving: 0})
    expect(await library.holding()).toEqual([{folder: 'Old/Kit', held: false}])
    expect(lab.snapshot()).toEqual(BASS)
    // What is typed now starts from where the folder is now.
    await carryOutAs(release('Bass'), {leaving: 1, arriving: 0})
    expect(await library.holding()).toEqual([{folder: 'Bass', held: false}, {folder: 'Old/Kit', held: false}])
    await expectSettled()
})

it('a held folder stays held when it is moved', async () => {
    await carryOut(library, holdOnly('Drums'))
    const change = await carryOutAs({kind: 'move', from: 'Drums', to: 'Kit'}, {leaving: 0, arriving: 0})
    const [kit, drums] = [{'Kit/kick.wav': 'kick', 'Kit/snare.wav': 'snare'}, {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare'}]
    expect(lab.snapshot()).toEqual(kit)
    await carryOutAs({kind: 'undo', change}, {leaving: 0, arriving: 0})
    expect(lab.snapshot()).toEqual(drums)
    await carryOutAs({kind: 'redo', change}, {leaving: 0, arriving: 0})
    expect(lab.snapshot()).toEqual(kit)
    await expectSettled()
})

it('what another machine moves into a released folder leaves here, and its own rules are its own', async () => {
    const twin = createTwin(lab)
    try {
        await carryOut(library, release('Drums'))
        await carryOut(await twin.open(), {kind: 'move', from: 'Bass', to: 'Drums/Bass'})
        lab.write('Bass/sub.wav', 'my sub')
        expect(await pull(lab, twin)).toMatchObject({merged: 'merged', kept: ['Bass/sub.wav'], missing: []})
        // An edit is not lost by it, and leaves once it is recorded.
        expect(lab.snapshot()).toEqual({'Bass/sub.wav': 'my sub'})
        expect(await library.status()).toMatchObject({waiting: [], scan: {...CLEAN, edited: [{path: 'Bass/sub.wav'}]}})
        await carryOutAs({kind: 'record'}, {leaving: 1, arriving: 0})
        expect(lab.snapshot()).toEqual({})
        expect(lab.isStored('my sub')).toBe(true)
        await expectSettled()

        await pull(twin, lab)
        expect(twin.snapshot()).toEqual({'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Drums/Bass/sub.wav': 'my sub'})
        expect(await (await twin.open()).holding()).toEqual([])
    } finally {
        twin.cleanUp()
    }
})
