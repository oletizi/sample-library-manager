/** What a sync brings and sends when a machine holds only some folders of the library. */
import {readFileSync} from "node:fs"
import path from "node:path"
import {onlyHeld} from "@/manager/holding/rules"
import {SyncProgress} from "@/manager/sync/types"
import {ChangeId, LibraryPath} from "@/manager/types"
import {BASS, hold, holdOnly, release, RELEASED_DRUMS, storeOf} from "../manager/holding-lab"
import {Contents, hashes, listed} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {edit} from "../manager/twin-lab"
import {overwrite, storedAt} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {add, createSyncLab, doOn, expectDone, FILES, KICK, lose, outcomeOf, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const SUB = 'Bass/sub.wav'
const move = (machine: LabMachine, from: LibraryPath, to: LibraryPath): Promise<ChangeId> => doOn(machine, {kind: 'move', from, to})
const storedOf = (machine: LabMachine, ...texts: readonly string[]): readonly string[] => texts.filter(text => machine.isStored(text))
const withAlso = (before: readonly string[], ...texts: readonly string[]): readonly string[] => [...before, ...texts.map(hashOf)].sort()

/** Two machines, of which the laptop has released Drums. The audio of that stays in its store. */
async function pairWithoutDrums(): Promise<{studio: LabMachine; laptop: LabMachine}> {
    const pair = await lab.pair()
    await doOn(pair.laptop, release('Drums'))
    return pair
}

/** Its folder has just these files, and nothing is told of it that would have to be put right. */
async function expectInOrder(machine: LabMachine, files: Contents): Promise<void> {
    expect(machine.snapshot()).toEqual(files)
    const {waiting, lastCopies, pending, sharing: {missing}} = await (await machine.open()).status()
    expect({waiting, lastCopies, pending, missing}).toEqual({waiting: [], lastCopies: [], pending: false, missing: []})
}

describe('what a sync fetches', () => {
    it('fetches nothing of a released folder, and does not tell it as missing', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        await add(studio, 'Drums/ride.wav', 'ride')
        await add(studio, 'Drums/lost.wav', 'lost')
        await edit(studio, KICK, 'kick, louder')
        await add(studio, 'Bass/low.wav', 'low')
        // Whether another machine has it does not matter here.
        lose(studio, 'lost')
        const before = storeOf(laptop)
        const steps: SyncProgress[] = []
        const report = await lab.sync(laptop, {onProgress: step => steps.push(step)})
        expectDone(report)
        expect([report.affected, outcomeOf(report, studio).audioFetched]).toEqual([1, 1])
        expect(steps.map(({direction, ofFiles, ofBytes}) => [direction, ofFiles, ofBytes])).toEqual([['fetching', 1, 3]])
        expect(storeOf(laptop)).toEqual(withAlso(before, 'low'))
        await expectInOrder(laptop, {...BASS, 'Bass/low.wav': 'low'})

        const {code, out} = await lab.cli(laptop, 'sync')
        expect([code, out]).toEqual([0, expect.stringContaining('Nothing changed here.')])
        expect(out).not.toContain('lost')
        // The other machine lacks the audio itself, and tells only that.
        const theirs = await lab.sync(studio)
        expect(theirs.missing).toEqual(['Drums/lost.wav'])
        expect(outcomeOf(theirs, laptop)).toMatchObject({problem: null, audioSent: 0, audioUnconfirmed: 0})
    })

    it('a folder released here and moved on another machine stays released under its new name', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        await move(studio, 'Drums', 'Kit')
        await add(studio, 'Kit/ride.wav', 'ride')
        const before = storeOf(laptop)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([report.affected, outcomeOf(report, studio).audioFetched, storeOf(laptop)]).toEqual([0, 0, before])
        expect(await (await laptop.open()).holding()).toEqual([{folder: 'Kit', held: false}])
        await expectInOrder(laptop, BASS)
    })

    it('a held folder moved on another machine stays held, and nothing is fetched again', async () => {
        const {studio, laptop} = await lab.pair()
        await doOn(laptop, holdOnly('Drums'))
        await move(studio, 'Drums', 'Kit/Acoustic')
        const before = storeOf(laptop)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([report.affected, outcomeOf(report, studio).audioFetched, storeOf(laptop)]).toEqual([2, 0, before])
        expect(await (await laptop.open()).holding()).toEqual(onlyHeld(['Kit/Acoustic']))
        await expectInOrder(laptop, {'Kit/Acoustic/kick.wav': 'kick', 'Kit/Acoustic/snare.wav': 'snare'})
    })

    it('a sample moved by another machine into a held folder comes, and one moved out leaves the folder', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        await add(studio, 'Drums/ride.wav', 'ride')
        expectDone(await lab.sync(laptop))
        expect(laptop.isStored('ride')).toBe(false)
        await move(studio, 'Drums/ride.wav', 'Bass/ride.wav')
        // The new version was made while it was still in the held folder, but it is not there any more.
        await edit(studio, SUB, 'sub, deeper')
        await move(studio, SUB, 'Drums/sub.wav')
        // Work of its own, so that the two histories have to be merged.
        await add(laptop, 'Keys/organ.wav', 'organ')
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([report.affected, outcomeOf(report, studio).audioFetched]).toEqual([2, 1])
        expect(storedOf(laptop, 'ride', 'sub, deeper')).toEqual(['ride'])
        await expectInOrder(laptop, {'Bass/ride.wav': 'ride', 'Keys/organ.wav': 'organ'})
    })

    it('a sample that one machine edits and another moves out of a held folder is not fetched', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        const attic = lab.twin(studio, 'attic')
        await lab.connect(laptop, attic)
        await edit(studio, SUB, 'sub, deeper')
        await move(attic, SUB, 'Drums/sub.wav')
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(report.machines.map(({audioFetched}) => audioFetched)).toEqual([0, 0])
        expect(laptop.isStored('sub, deeper')).toBe(false)
        await expectInOrder(laptop, {})
    })

    it('hold of a folder whose audio is not here: status tells it as missing until the next sync, which brings it', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        await add(studio, 'Drums/ride.wav', 'ride')
        expectDone(await lab.sync(laptop))
        await doOn(laptop, hold('Drums'))
        expect((await (await laptop.open()).status()).sharing.missing).toEqual(['Drums/ride.wav'])
        expect(laptop.snapshot()).toEqual(FILES)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([report.affected, outcomeOf(report, studio).audioFetched]).toEqual([1, 1])
        await expectInOrder(laptop, {...FILES, 'Drums/ride.wav': 'ride'})
    })

    it('--all-versions brings every version of what belongs here, and nothing else', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        await edit(studio, KICK, 'kick, louder')
        await edit(studio, KICK, 'kick, right')
        await edit(studio, SUB, 'sub, deeper')
        await edit(studio, SUB, 'sub, right')
        for (const name of ['Bass/gone.wav', 'Drums/gone too.wav']) {
            await add(studio, name, name)
            await doOn(studio, {kind: 'delete', path: name})
        }
        const before = storeOf(laptop)
        expectDone(await lab.sync(laptop))
        expect(storeOf(laptop)).toEqual(withAlso(before, 'sub, right'))
        // What no machine has is told if it belongs here, and only then.
        lose(studio, 'kick, louder', 'sub, deeper')
        const report = await lab.sync(laptop, {allVersions: true})
        expect(outcomeOf(report, studio)).toMatchObject({problem: null, audioFetched: 1})
        expect([report.missing, report.missingOldVersions]).toEqual([[], [hashOf('sub, deeper')]])
        expect(storeOf(laptop)).toEqual(withAlso(before, 'sub, right', 'Bass/gone.wav'))
        await expectInOrder(laptop, {[SUB]: 'sub, right'})
    })

    it('a damaged stored copy is replaced if the sample belongs here, and left alone if not', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        for (const text of ['kick', 'sub']) {
            overwrite(storedAt(laptop, text), text.toUpperCase())
        }
        expect((await (await laptop.open()).check()).damaged).toHaveLength(2)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(outcomeOf(report, studio).audioFetched).toBe(1)
        expect(storedOf(laptop, 'kick', 'sub')).toEqual(['sub'])
        expect(laptop.snapshot()).toEqual(BASS)
    })

    it('a machine that was put back from a backup goes by the rules that the others have of it', async () => {
        const {studio, laptop} = await lab.pair()
        const backup = lab.twin(laptop, 'backup')
        await doOn(laptop, release('Drums'))
        expectDone(await lab.sync(laptop))
        expectDone(await lab.sync(studio))
        await add(studio, 'Drums/ride.wav', 'ride')
        // It knows neither of the release nor of what came after, and has work of its own.
        const file = path.join(backup.data, 'machine.json')
        overwrite(file, readFileSync(file, 'utf8').replace(backup.id, laptop.id))
        await add(backup, 'Keys/organ.wav', 'organ')
        const report = await lab.sync(backup)
        expect([outcomeOf(report, studio).audioFetched, backup.isStored('ride'), report.missing]).toEqual([0, false, []])
        expect(await (await backup.open()).holding()).toEqual(RELEASED_DRUMS)
        expect(backup.snapshot()).toEqual({...BASS, 'Keys/organ.wav': 'organ'})
    })
})

describe('what a sync sends', () => {
    it('sends to a machine only what belongs there, and to an archive everything', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        const attic = lab.twin(studio, 'attic')
        await (await attic.open()).setArchive(true)
        await lab.connect(studio, attic)
        expectDone(await lab.sync(laptop))
        await add(studio, 'Drums/ride.wav', 'ride')
        await add(studio, 'Bass/low.wav', 'low')
        await edit(studio, 'Bass/low.wav', 'low, right')
        const before = storeOf(laptop)
        const report = await lab.sync(studio)
        expectDone(report)
        expect([outcomeOf(report, laptop).audioSent, outcomeOf(report, attic).audioSent]).toEqual([1, 3])
        expect(storeOf(laptop)).toEqual(withAlso(before, 'low, right'))
        expect(storedOf(attic, 'ride', 'low', 'low, right')).toEqual(['ride', 'low', 'low, right'])
        const {code, out} = await lab.cli(laptop, 'sync')
        expect([code, out]).toEqual([0, expect.stringContaining('1 sample changed here.')])
        await expectInOrder(laptop, {...BASS, 'Bass/low.wav': 'low, right'})
    })

    it('a machine that holds only a part sends what others lack too, also of what does not belong here', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        const attic = lab.twin(studio, 'attic')
        await (await attic.open()).setArchive(true)
        lose(studio, 'kick')
        lose(attic, 'snare')
        await lab.connect(laptop, attic)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([outcomeOf(report, studio).audioSent, outcomeOf(report, attic).audioSent]).toEqual([1, 1])
        expect([studio.isStored('kick'), attic.isStored('snare')]).toEqual([true, true])
    })

    it('rules that changed since they were known are no fault: what lacks is fetched there, and what came for nothing does no harm', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        await add(studio, 'Drums/ride.wav', 'ride')
        expectDone(await lab.sync(studio))
        expect(laptop.isStored('ride')).toBe(false)
        await doOn(laptop, hold('Drums'))
        const fetched = await lab.sync(laptop)
        expectDone(fetched)
        expect(outcomeOf(fetched, studio).audioFetched).toBe(1)
        await expectInOrder(laptop, {...FILES, 'Drums/ride.wav': 'ride'})

        await add(studio, 'Drums/crash.wav', 'crash')
        const sent = await lab.sync(studio)
        expectDone(sent)
        expect(outcomeOf(sent, laptop).audioSent).toBe(1)
        await doOn(laptop, release('Drums'))
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([report.affected, laptop.isStored('crash')]).toEqual([0, true])
        await expectInOrder(laptop, BASS)
    })

    it('the rules of a machine are known on every other after a sync', async () => {
        const {studio, laptop} = await pairWithoutDrums()
        const attic = lab.twin(studio, 'attic')
        await lab.connect(attic, studio)
        for (const machine of [laptop, studio, attic]) {
            expectDone(await lab.sync(machine))
        }
        for (const machine of [laptop, studio, attic]) {
            const journal = await machine.journal()
            expect((await journal.writtenRules(laptop.id)).rules).toEqual(RELEASED_DRUMS)
            expect((await journal.writtenRules(studio.id)).rules).toEqual([])
        }
        // They are about the laptop alone.
        expect([studio.snapshot(), attic.snapshot(), laptop.snapshot()]).toEqual([FILES, FILES, BASS])
    })
})

it('an unrecorded edit of a sample that another machine moved to a released folder stays, and can be recorded', async () => {
    const {studio, laptop} = await pairWithoutDrums()
    laptop.write(SUB, 'my own work')
    await move(studio, SUB, 'Drums/sub.wav')
    const report = await lab.sync(laptop)
    expect(report).toMatchObject({missing: [], unrecorded: {files: [SUB]}})
    expect(laptop.snapshot()).toEqual({[SUB]: 'my own work'})
    await doOn(laptop, {kind: 'record'})
    expect(laptop.isStored('my own work')).toBe(true)
    // Nothing of it is lost: the library has the edit, and so has the other machine after the next sync.
    const files = {[KICK]: 'kick', 'Drums/snare.wav': 'snare', 'Drums/sub.wav': 'my own work'}
    expect(await listed(await laptop.open())).toEqual(hashes(files))
    expectDone(await lab.sync(laptop))
    expect(studio.isStored('my own work')).toBe(true)
    expectDone(await lab.sync(studio))
    expect(studio.snapshot()).toEqual(files)
})
