/** Changes to samples whose audio is not on this machine, but on an archive. */
import fs from "node:fs"
import path from "node:path"
import {isEdited, loadState} from "@/manager/folder-state"
import {savePeers} from "@/manager/sync/peers"
import {ApplyResult, SampleLibrary} from "@/manager/sample-library"
import {ChangeId, LibraryPath, Operation, Plan} from "@/manager/types"
import {overwrite, put, storedAt} from "../sync/audio-lab"
import {setArchive, storedOf, withArchive, withoutDrums} from "../sync/leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "../sync/machine-lab"
import {
    add, changePeer, createSyncLab, doOn, expectDone, FILES, headOf, KICK, lose, peersOf, SyncLab,
} from "../sync/sync-lab"
import {BASS, hold, release} from "./holding-lab"
import {bringIn, choose, damage, importOf, oldFolder} from "./import-lab"
import {carryOut, hashes, isStop, listed, refusal, stoppingAt} from "./library-lab"
import {CLEAN, edit, stateOf} from "./twin-lab"

jest.setTimeout(120_000)

const SUB = 'Bass/sub.wav'
const SNARE = 'Drums/snare.wav'
const LOUDER = 'kick, louder'
const RIGHT = 'kick, right'
const NOTHING_TOLD = {kept: [], missing: [], toFetch: []}

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

/** An archive that has every version, and a laptop that has only the newest one of the kick, which `change` made of the one before. */
async function lastEditHere(): Promise<{studio: LabMachine; laptop: LabMachine; change: ChangeId}> {
    const {studio, laptop} = await withArchive(lab)
    await edit(studio, KICK, LOUDER)
    const change = await edit(studio, KICK, RIGHT)
    expectDone(await lab.sync(laptop))
    expect(storedOf(laptop, LOUDER, RIGHT)).toEqual([RIGHT])
    return {studio, laptop, change}
}

/** The same, and the last edit has been undone here. */
async function undoneHere(): Promise<{studio: LabMachine; laptop: LabMachine; change: ChangeId; undo: ChangeId}> {
    const found = await lastEditHere()
    const undo = await doOn(found.laptop, {kind: 'undo', change: found.change})
    expect(found.laptop.read(KICK)).toBe(RIGHT)
    return {...found, undo}
}

/** Carries it out, and requires that the plan has told of the same audio as the result. */
async function agreed(library: SampleLibrary, operation: Operation): Promise<{plan: Plan; result: ApplyResult}> {
    const plan = await library.plan(operation)
    const result = await library.apply(plan)
    expect(plan).toMatchObject({toFetch: result.toFetch})
    return {plan, result}
}

/** Its folder shows this and nothing is left to do, though the machine need not hold all that it lists. */
async function expectShown(machine: LabMachine, files: Record<string, string>): Promise<void> {
    expect(machine.snapshot()).toEqual(files)
    const status = await (await machine.open()).status()
    expect(status).toMatchObject({pending: false, waiting: [], lastCopies: [], inTheWay: [], scan: CLEAN, sharing: {missing: []}})
}

const missingOn = async (machine: LabMachine): Promise<readonly LibraryPath[]> => (await (await machine.open()).status()).sharing.missing

describe('samples that are not held', () => {
    it('mv, rm and find work for samples that are not held', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        expectDone(await lab.sync(laptop))
        expect(storedOf(laptop, 'kick', 'snare')).toEqual([])
        const library = await laptop.open()
        expect((await agreed(library, {kind: 'move', from: KICK, to: 'Drums/Best/kick.wav'})).result).toMatchObject({affected: 1, ...NOTHING_TOLD})
        expect((await agreed(library, {kind: 'delete', path: SNARE})).result).toMatchObject({affected: 1, ...NOTHING_TOLD})
        expect(await library.find('kick')).toMatchObject([{path: 'Drums/Best/kick.wav', held: false}])
        await expectShown(laptop, BASS)
        expectDone(await lab.sync(laptop))
        await lab.sync(studio)
        expect(studio.snapshot()).toEqual({...BASS, 'Drums/Best/kick.wav': 'kick'})
    })

    it('undo of a delete in a released folder is recorded and brings no file', async () => {
        const {laptop} = await withoutDrums(lab)
        expectDone(await lab.sync(laptop))
        const library = await laptop.open()
        const gone = await doOn(laptop, {kind: 'delete', path: 'Drums'})
        const {plan, result} = await agreed(library, {kind: 'undo', change: gone})
        expect(result).toMatchObject({affected: 2, skipped: [], ...NOTHING_TOLD})
        expect(plan.here).toEqual({leaving: 0, arriving: 0})
        expect(await listed(library)).toEqual(hashes(FILES))
        await expectShown(laptop, BASS)
        expectDone(await lab.sync(laptop))
        expect(storedOf(laptop, 'kick', 'snare')).toEqual([])
        await expectShown(laptop, BASS)

        // And the other way round.
        expect((await agreed(library, {kind: 'redo', change: gone})).result).toMatchObject({affected: 2, ...NOTHING_TOLD})
        expect(await listed(library)).toEqual(hashes(BASS))
    })

    it('one that begins to belong here is told as to fetch, whatever brings it', async () => {
        const {laptop} = await withoutDrums(lab)
        expectDone(await lab.sync(laptop))
        const library = await laptop.open()
        expect((await agreed(library, {kind: 'move', from: KICK, to: 'Bass/kick.wav'})).result)
            .toMatchObject({kept: [], missing: [], toFetch: ['Bass/kick.wav']})
        // Whatever is still waiting is told of each time.
        expect((await agreed(library, hold('Drums'))).result).toMatchObject({kept: [], missing: [], toFetch: ['Bass/kick.wav', SNARE]})
        await expect(missingOn(laptop)).resolves.toEqual(['Bass/kick.wav', SNARE])
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, {...BASS, 'Bass/kick.wav': 'kick', [SNARE]: 'snare'})
    })

    it('what no archive has confirmed is told as missing, and never as both', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        expectDone(await lab.sync(laptop))
        lose(studio, 'snare')
        expect((await lab.sync(laptop)).missing).toEqual([])
        expect((await agreed(await laptop.open(), hold('Drums'))).result).toMatchObject({kept: [], missing: [SNARE], toFetch: [KICK]})
    })
})

describe('an undo that needs audio which only the archive has', () => {
    it('undo of an edit whose older version only the archive has: recorded, told as to fetch, and there after the next sync', async () => {
        const {studio, laptop, change} = await lastEditHere()
        const library = await laptop.open()
        const {result} = await agreed(library, {kind: 'undo', change})
        expect(result).toMatchObject({affected: 1, kept: [], missing: [], toFetch: [KICK]})
        expect(await listed(library)).toEqual(hashes({...FILES, [KICK]: LOUDER}))
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(report.affected).toBe(1)
        await expectShown(laptop, {...FILES, [KICK]: LOUDER})
        await lab.sync(studio)
        await expectShown(studio, {...FILES, [KICK]: LOUDER})
        // Nothing is left to be told.
        expect((await agreed(library, {kind: 'move', from: SUB, to: 'low.wav'})).result).toMatchObject(NOTHING_TOLD)
    })

    it('until then the file in the folder stays as it is, and status tells the sample as missing', async () => {
        const {laptop} = await undoneHere()
        const library = await laptop.open()
        const {status, others} = {status: await library.status(), others: laptop.snapshot()}
        expect(others).toEqual({...FILES, [KICK]: RIGHT})
        expect(status).toMatchObject({pending: false, waiting: [KICK], lastCopies: [], scan: CLEAN, sharing: {missing: [KICK]}})
        // It is no edit, so there is nothing to record, and nothing to be put in order.
        expect(await refusal(library.plan({kind: 'record'}))).toMatchObject({code: 'NOTHING_TO_DO'})
        expect(await library.finishPending()).toBeNull()
        expect(laptop.read(KICK)).toBe(RIGHT)
        expect(await listed(library)).toEqual(hashes({...FILES, [KICK]: LOUDER}))
    })

    it('a deleted sample comes back with the next sync, and a file of the owner in its place stays', async () => {
        const {studio, laptop} = await withArchive(lab)
        await add(studio, 'Bass/deep.wav', 'deep')
        const change = await doOn(studio, {kind: 'delete', path: 'Bass'})
        expectDone(await lab.sync(laptop))
        lose(laptop, 'sub')
        const library = await laptop.open()
        laptop.write(SUB, 'a file of the owner')
        // The place is taken, so this one is left out, and only the other one is to be fetched.
        const {result} = await agreed(library, {kind: 'undo', change})
        expect(result).toMatchObject({affected: 1, skipped: [{path: SUB, reason: 'path-taken'}], missing: [], toFetch: ['Bass/deep.wav']})
        laptop.write('Bass/deep.wav', 'another file of the owner')
        // Now it is in the way, which is what there is to tell.
        expect((await agreed(library, {kind: 'move', from: SNARE, to: 'snare.wav'})).result)
            .toMatchObject({kept: ['Bass/deep.wav'], missing: [], toFetch: []})
        await lab.sync(laptop)
        expect(laptop.snapshot()).toEqual(
            {[KICK]: 'kick', 'snare.wav': 'snare', [SUB]: 'a file of the owner', 'Bass/deep.wav': 'another file of the owner'})
    })
})

describe('without the word of an archive it is refused as before, and nothing is recorded', () => {
    async function expectRefused(laptop: LabMachine, change: ChangeId, message: RegExp): Promise<void> {
        const before = await headOf(laptop)
        const library = await laptop.open()
        expect(await library.plan({kind: 'undo', change})).toMatchObject({toFetch: []})
        const refused = await refusal(carryOut(library, {kind: 'undo', change}))
        expect(refused).toMatchObject({code: 'MISSING_CONTENT', message: expect.stringMatching(message), details: [KICK]})
        expect(await headOf(laptop)).toBe(before)
        expect(laptop.snapshot()).toEqual({...FILES, [KICK]: RIGHT})
        expect(await library.status()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
    }
    const archivedOn = (laptop: LabMachine, {id}: Pick<LabMachine, 'id'>): string => path.join(laptop.data, 'archived', id)

    it('the other machine is no archive', async () => {
        const {studio, laptop, change} = await lastEditHere()
        await changePeer(laptop, studio, {machine: {...(await peersOf(laptop))[0].machine, archive: false}})
        await expectRefused(laptop, change, /not on this machine.*sample-library sync --all-versions/)
    })

    it('for a folder that is not held it says that a sync alone does not fetch it, and what does', async () => {
        const {laptop} = await withoutDrums(lab)
        const change = await doOn(laptop, {kind: 'delete', path: KICK})
        expectDone(await lab.sync(laptop))
        fs.rmSync(path.join(laptop.data, 'peers.json'))
        const {message} = await refusal(carryOut(await laptop.open(), {kind: 'undo', change}))
        expect(message).toMatch(/does not hold is not fetched: .*reach an archive.*hold the folder first/)
        expect(await listed(await laptop.open())).toEqual(hashes({...BASS, [SNARE]: 'snare'}))
    })

    it('the archive did not have it at the last sync', async () => {
        const {studio, laptop, change} = await lastEditHere()
        lose(studio, LOUDER)
        await lab.sync(laptop)
        // That it has it again is not known here before the next sync.
        put(studio, [LOUDER])
        await expectRefused(laptop, change, /not on this machine/)
        expectDone(await lab.sync(laptop))
        expect((await carryOut(await laptop.open(), {kind: 'undo', change})).toFetch).toEqual([KICK])
    })

    it.each([
        ['its list', (laptop: LabMachine, studio: LabMachine) => archivedOn(laptop, studio), /could not be read: .*sample-library sync/],
        ['the list of machines', (laptop: LabMachine) => path.join(laptop.data, 'peers.json'), /Bad list of known machines.*sample-library connect/],
    ] as const)('%s cannot be read, and the message says so', async (_, fileOf, trouble) => {
        const {studio, laptop, change} = await lastEditHere()
        const file = fileOf(laptop, studio)
        expect(fs.existsSync(file)).toBe(true)
        overwrite(file, 'no list')
        const library = await laptop.open()
        const before = await headOf(laptop)
        expect(await refusal(carryOut(library, {kind: 'undo', change})))
            .toMatchObject({code: 'MISSING_CONTENT', message: expect.stringMatching(trouble), details: [KICK]})
        expect(await headOf(laptop)).toBe(before)
        // A change that needs no audio goes on.
        expect(await carryOut(library, {kind: 'move', from: SUB, to: 'low.wav'})).toMatchObject({affected: 1, ...NOTHING_TOLD})
    })

    it('only this machine itself is said to have it', async () => {
        const {studio, laptop, change} = await lastEditHere()
        await setArchive(laptop, true)
        fs.renameSync(archivedOn(laptop, studio), archivedOn(laptop, laptop))
        const [{machine, ...peer}] = await peersOf(laptop)
        await savePeers(path.join(laptop.data, 'peers.json'), [{...peer, machine: {...machine, id: laptop.id}}])
        await expectRefused(laptop, change, /not on this machine/)
    })

    it.each([
        ['with its size kept', (laptop: LabMachine) => damage(laptop, LOUDER)],
        ['cut short', (laptop: LabMachine) => overwrite(storedAt(laptop, LOUDER), 'kic')],
    ])('the stored copy here is damaged, %s, though the archive has it; check and sync heal it', async (_, spoil) => {
        const {laptop, change} = await lastEditHere()
        put(laptop, [LOUDER])
        spoil(laptop)
        await expectRefused(laptop, change, /stored audio that is damaged.*sample-library check.*sample-library sync/)
        await (await laptop.open()).check()
        expectDone(await lab.sync(laptop))
        expect(await carryOut(await laptop.open(), {kind: 'undo', change})).toMatchObject({affected: 1, ...NOTHING_TOLD})
        expect(laptop.read(KICK)).toBe(LOUDER)
    })
})

describe('an edit by the owner before the audio has come', () => {
    it('stays when the sync brings the audio, and is recorded beside the sample', async () => {
        const {laptop} = await undoneHere()
        laptop.write(KICK, 'an edit')
        expect(await missingOn(laptop)).toEqual([KICK])
        const report = await lab.sync(laptop)
        expect(report).toMatchObject({missing: [], kept: [KICK]})
        expect([laptop.read(KICK), storedOf(laptop, LOUDER)]).toEqual(['an edit', [LOUDER]])
        const {result} = await agreed(await laptop.open(), {kind: 'record'})
        expect(result).toMatchObject({affected: 1, ...NOTHING_TOLD})
        await expectShown(laptop, {...FILES, [KICK]: LOUDER, 'Drums/kick (edited copy).wav': 'an edit'})
    })

    it('stays also if it kept the size and time of the file', async () => {
        const {laptop} = await undoneHere()
        laptop.editSecretly(KICK, 'kick, wrong')
        expect(await lab.sync(laptop)).toMatchObject({missing: [], kept: [KICK]})
        expect([laptop.read(KICK), storedOf(laptop, LOUDER)]).toEqual(['kick, wrong', [LOUDER]])
        // From here on it is read by every scan, whatever its size and time.
        const entry = (await loadState(stateOf(laptop)))?.entries.get(KICK)
        expect({entry, isMarked: entry !== undefined && isEdited(entry)}).toMatchObject({isMarked: true})
        // Where a copy does not keep the time of its source, the file is as new as the sync, so no test may count on its age.
        const {mtime} = fs.statSync(path.join(laptop.folder, KICK))
        expect((await agreed(await laptop.open({now: () => mtime}), {kind: 'record'})).result)
            .toMatchObject({affected: 0, skipped: [{path: KICK, reason: 'still-changing'}]})
        expect((await agreed(await laptop.open({settleMs: 0}), {kind: 'record'})).result).toMatchObject({affected: 1, skipped: [], ...NOTHING_TOLD})
        await expectShown(laptop, {...FILES, [KICK]: LOUDER, 'Drums/kick (edited copy).wav': 'kick, wrong'})
    })

    it('recorded before the sync, it is a sample of its own, and the undone version comes to its place', async () => {
        const {laptop} = await undoneHere()
        laptop.write(KICK, 'an edit')
        const library = await laptop.open()
        const {result} = await agreed(library, {kind: 'record'})
        expect(result).toMatchObject({affected: 1, kept: [], missing: [], toFetch: [KICK]})
        expect(await listed(library)).toEqual(hashes({...FILES, [KICK]: LOUDER, 'Drums/kick (edited copy).wav': 'an edit'}))
        expect(await library.status()).toMatchObject({waiting: [KICK], scan: CLEAN, sharing: {missing: [KICK]}})
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, {...FILES, [KICK]: LOUDER, 'Drums/kick (edited copy).wav': 'an edit'})
    })

    it('while there is one, rm and release are refused, and mv takes it along', async () => {
        const {laptop} = await undoneHere()
        laptop.write(KICK, 'an edit')
        const library = await laptop.open()
        for (const operation of [{kind: 'delete', path: KICK} as const, release('Drums')]) {
            expect(await refusal(library.plan(operation))).toMatchObject({code: 'UNRECORDED_EDITS'})
        }
        // As the edit is in its place, the sample is told as kept.
        expect((await agreed(library, {kind: 'move', from: KICK, to: 'Kits/kick.wav'})).result)
            .toMatchObject({kept: ['Kits/kick.wav'], missing: [], toFetch: []})
        await lab.sync(laptop)
        expect(laptop.snapshot()).toEqual({...BASS, [SNARE]: 'snare', 'Kits/kick.wav': 'an edit'})
    })

    it('a file that the owner removes in that time comes back with the older version', async () => {
        const {laptop} = await undoneHere()
        laptop.remove(KICK)
        const library = await laptop.open()
        expect((await agreed(library, {kind: 'move', from: SUB, to: 'low.wav'})).result).toMatchObject({kept: [], missing: [], toFetch: [KICK]})
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, {'low.wav': 'sub', [SNARE]: 'snare', [KICK]: LOUDER})
    })
})

describe('another change before the audio has come', () => {
    const {[KICK]: _, ...OTHERS} = FILES
    it.each<[string, (undone: {change: ChangeId; undo: ChangeId}) => Operation, Record<string, string>, readonly LibraryPath[], Record<string, string>]>([
        ['undo of the undo', ({undo}) => ({kind: 'undo', change: undo}), {...FILES, [KICK]: RIGHT}, [], {...FILES, [KICK]: RIGHT}],
        ['redo', ({change}) => ({kind: 'redo', change}), {...FILES, [KICK]: RIGHT}, [], {...FILES, [KICK]: RIGHT}],
        ['mv', () => ({kind: 'move', from: 'Drums', to: 'Kits'}), {...BASS, 'Kits/kick.wav': RIGHT, 'Kits/snare.wav': 'snare'}, ['Kits/kick.wav'],
            {...BASS, 'Kits/kick.wav': LOUDER, 'Kits/snare.wav': 'snare'}],
        ['rm', () => ({kind: 'delete', path: KICK}), OTHERS, [], OTHERS],
        ['release', () => release('Drums'), BASS, [], BASS],
    ])('%s works, and leaves no file that nothing explains', async (_name, operationOf, now, toFetch, later) => {
        const {laptop, ...undone} = await undoneHere()
        const library = await laptop.open()
        const {result} = await agreed(library, operationOf(undone))
        expect(result).toMatchObject({kept: [], missing: [], toFetch})
        expect(laptop.snapshot()).toEqual(now)
        expect(await library.status()).toMatchObject({pending: false, waiting: toFetch, lastCopies: [], scan: CLEAN, sharing: {missing: toFetch}})
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, later)
    })

    it('undo of the undo works also where a second one needs audio from the archive again', async () => {
        const {laptop, studio} = await undoneHere()
        const older = (await (await laptop.open()).log({path: KICK})).filter(({kind}) => kind === 'edit')[1]
        lose(laptop, 'kick')
        // Back from the louder one, which has not come yet, to the first of all.
        const {result} = await agreed(await laptop.open(), {kind: 'undo', change: older.id})
        expect(result).toMatchObject({affected: 1, kept: [], missing: [], toFetch: [KICK]})
        expect(laptop.read(KICK)).toBe(RIGHT)
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, FILES)
        expect(storedOf(studio, 'kick', LOUDER, RIGHT)).toEqual(['kick', LOUDER, RIGHT])
    })
})

describe('trouble on the way', () => {
    it.each(['committed', 'projected'] as const)('an undo that is stopped at "%s" is finished by the next change, with the file as it was', async step => {
        const {laptop, change} = await lastEditHere()
        const work = laptop.open(stoppingAt(step)).then(library => carryOut(library, {kind: 'undo', change}))
        expect(isStop(await work.then(() => null, e => e))).toBe(true)
        expect(laptop.snapshot()).toEqual({...FILES, [KICK]: RIGHT})
        const library = await laptop.open()
        expect((await agreed(library, {kind: 'move', from: SUB, to: 'low.wav'})).result).toMatchObject({kept: [], missing: [], toFetch: [KICK]})
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, {'low.wav': 'sub', [SNARE]: 'snare', [KICK]: LOUDER})
    })

    it('what an interrupted change left is told once, by where it is now, and not if it does not belong here any more', async () => {
        const {laptop, change} = await lastEditHere()
        const plan = await (await laptop.open()).plan(release('Drums'))
        const work = laptop.open(stoppingAt('committed')).then(library => carryOut(library, {kind: 'undo', change}))
        expect(isStop(await work.then(() => null, e => e))).toBe(true)
        // It finishes the undo first, of which it would tell otherwise.
        const result = await (await laptop.open()).apply({...plan, expectedHead: await headOf(laptop)})
        expect(result).toMatchObject(NOTHING_TOLD)
        await expectShown(laptop, BASS)
    })

    it('if the state of the folder is lost, the file still counts as the version that it is', async () => {
        const {laptop} = await undoneHere()
        await carryOut(await laptop.open(), {kind: 'move', from: SUB, to: 'low.wav'})
        fs.rmSync(stateOf(laptop))
        const library = await laptop.open()
        expect(await library.status()).toMatchObject({scan: CLEAN})
        expect(await refusal(library.plan({kind: 'record'}))).toMatchObject({code: 'NOTHING_TO_DO'})
        expectDone(await lab.sync(laptop))
        await expectShown(laptop, {'low.wav': 'sub', [SNARE]: 'snare', [KICK]: LOUDER})
    })
})

describe('import', () => {
    it('moves samples whose audio is only on the archive, and tells of what is still to fetch', async () => {
        const {laptop} = await undoneHere()
        await doOn(laptop, release('Bass'))
        lose(laptop, 'sub')
        const old = oldFolder(laptop, {'Drums/low.wav': 'sub'})
        const library = await laptop.open()
        const {result} = await agreed(library, importOf(old, ...choose('moved', '')))
        // It has stored the audio of what it moved here.
        expect(result).toMatchObject({affected: 1, kept: [], missing: [], toFetch: [KICK]})
        expect(laptop.snapshot()).toEqual({[KICK]: RIGHT, [SNARE]: 'snare', 'Drums/low.wav': 'sub'})
    })

    it('that brings the audio itself has nothing to fetch', async () => {
        const {laptop} = await undoneHere()
        const old = oldFolder(laptop, {[KICK]: LOUDER, 'new.wav': 'new'})
        const library = await laptop.open()
        const plan = await library.plan(importOf(old))
        expect(plan).toMatchObject({toFetch: []})
        expect(await bringIn(library, old)).toMatchObject({affected: 1, ...NOTHING_TOLD})
        await expectShown(laptop, {...FILES, [KICK]: LOUDER, 'new.wav': 'new'})
    })
})

it('restore names the audio that is not here and writes nothing', async () => {
    const {laptop} = await withoutDrums(lab)
    const change = await headOf(laptop)
    expectDone(await lab.sync(laptop))
    const to = path.join(laptop.root, 'then')
    const before = fs.readdirSync(laptop.root).sort()
    const refused = await refusal((await laptop.open()).restore(change, to))
    expect(refused).toMatchObject({code: 'MISSING_CONTENT', details: [KICK, SNARE], message: expect.stringContaining(JSON.stringify(KICK))})
    expect(fs.readdirSync(laptop.root).sort()).toEqual(before)
})
