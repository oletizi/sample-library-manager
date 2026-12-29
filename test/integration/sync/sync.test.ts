/** What a sync does if nothing goes wrong. What an archive gets is in sync-archive.test.ts. */
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {copyName, edit, inHashOrder} from "../manager/twin-lab"
import {listed, stoppingAt, stopped, carryOut} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {put} from "./audio-lab"
import {NOT_LISTENING} from "./ssh-lab"
import {
    add, ALL_DONE, changePeer, createSyncLab, doOn, expectDone, expectSame, FILES, headOf, KICK, lose, outcomeOf, SyncLab,
} from "./sync-lab"

// Each of these does several syncs, each of which connects a dozen times.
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

const [FIRST, SECOND] = inHashOrder('version one', 'version two')

describe('a sync', () => {
    it('after one sync here and one there, both have the same library, folder and history', async () => {
        const {studio, laptop} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        await edit(studio, KICK, 'kick, louder')
        await doOn(studio, {kind: 'move', from: 'Bass', to: 'Low'})
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(report).toMatchObject({head: await headOf(laptop), affected: 2})
        expect(outcomeOf(report, studio)).toMatchObject({audioFetched: 1, audioSent: 1, note: null})
        expectDone(await lab.sync(studio))
        await expectSame({'Hats/closed.wav': 'closed', [KICK]: 'kick, louder', 'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub'}, laptop, studio)
    })

    it('one direction is enough: the other machine gets history and audio, and its folder stays until it syncs', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await lab.connect(laptop, studio)
        await add(laptop, 'Hats/closed.wav', 'closed')
        const before = await headOf(studio)
        expectDone(await lab.sync(laptop))
        expect(studio.isStored('closed')).toBe(true)
        expect((await (await studio.journal()).received()).get(laptop.id)).toBe(await headOf(laptop))
        expect([studio.snapshot(), await headOf(studio)]).toEqual([FILES, before])
        expect(await lab.sync(studio)).toMatchObject({affected: 1, machines: [], missing: [], kept: []})
        await expectSame({...FILES, 'Hats/closed.wav': 'closed'}, laptop, studio)
    })

    it('reports delivered, and applied only once the other machine has merged', async () => {
        const {studio, laptop} = await lab.pair()
        const change = await add(laptop, 'Hats/closed.wav', 'closed')
        const known = async () => (await (await laptop.open()).status()).sharing.machines
        for (let time = 0; time < 2; time++) {
            expect(outcomeOf(await lab.sync(laptop), studio)).toMatchObject({...ALL_DONE, applied: false})
            expect(await known()).toMatchObject([{delivered: change, applied: false, problem: null, lastSync: expect.any(String)}])
        }
        await (await studio.open()).mergeReceived()
        expect(outcomeOf(await lab.sync(laptop), studio)).toMatchObject({...ALL_DONE, applied: true})
        expect(await known()).toMatchObject([{delivered: change, applied: true}])
    })

    it('passes changes on: what one machine got from a second reaches a third', async () => {
        const studio = await lab.machine('studio')
        const [laptop, attic] = [lab.twin(studio, 'laptop'), lab.twin(studio, 'attic')]
        await lab.connect(laptop, studio)
        await lab.connect(studio, attic)
        await add(laptop, 'Hats/closed.wav', 'closed')
        await lab.sync(laptop)
        // It merges what the laptop has delivered before it sends anything on.
        expectDone(await lab.sync(studio))
        expect(attic.isStored('closed')).toBe(true)
        await lab.sync(attic)
        await expectSame({...FILES, 'Hats/closed.wav': 'closed'}, laptop, studio, attic)
    })

    it('a new version stays out of the folder until its audio is there; the old file stays', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        lose(studio, 'kick, louder')
        const report = await lab.sync(laptop)
        expect(report).toMatchObject({missing: [KICK], missingOldVersions: [], kept: []})
        // Nobody claimed to have it, so the machine did all that was asked of it.
        expect(outcomeOf(report, studio)).toMatchObject(ALL_DONE)
        expect(laptop.read(KICK)).toBe('kick')
        expect((await (await laptop.open()).status()).sharing.missing).toEqual([KICK])

        put(studio, ['kick, louder'])
        const later = await lab.sync(laptop)
        expectDone(later)
        expect(later.affected).toBe(1)
        await expectSame({...FILES, [KICK]: 'kick, louder'}, laptop, studio)
    })

    it('fetches the audio of an edit that wins over a delete, though no machine shows it live', async () => {
        const studio = await lab.machine('studio')
        const [laptop, attic] = [lab.twin(studio, 'laptop'), lab.twin(studio, 'attic')]
        await lab.connect(attic, studio, laptop)
        await edit(laptop, KICK, SECOND)
        await doOn(laptop, {kind: 'delete', path: KICK})
        await edit(studio, KICK, FIRST)
        for (const [machine, content] of [[laptop, undefined], [studio, FIRST]] as const) {
            expect((await listed(await machine.open()))[KICK]).toBe(content === undefined ? undefined : hashOf(content))
        }
        expectDone(await lab.sync(attic))
        await lab.sync(studio)
        await expectSame({...FILES, [KICK]: FIRST, [copyName(KICK, SECOND)]: SECOND}, attic, studio)
    })

    it('with no machine in reach, merges what was delivered earlier and finishes what is pending', async () => {
        const {studio, laptop} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        await lab.sync(laptop)
        await changePeer(studio, laptop, {address: NOT_LISTENING})
        // Recorded, but the folder has not followed.
        const interrupted = await studio.open(stoppingAt('committed'))
        await stopped(carryOut(interrupted, {kind: 'move', from: 'Bass', to: 'Low'}))
        const report = await lab.sync(studio)
        expect(report).toMatchObject({affected: 2, missing: [], kept: [], machines: [{
            address: NOT_LISTENING, reached: false, received: false, delivered: false, applied: false,
            problem: expect.stringContaining('Connection refused'),
        }]})
        await expectSame({[KICK]: 'kick', 'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub', 'Hats/closed.wav': 'closed'}, studio)
    })

    it('keeps an unrecorded edit here, and reports it', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        laptop.write(KICK, 'my own kick')
        const report = await lab.sync(laptop)
        expect(report).toMatchObject({kept: [KICK], missing: []})
        expect(laptop.read(KICK)).toBe('my own kick')
        expect((await (await laptop.open()).status()).scan.edited.map(({path}) => path)).toEqual([KICK])
    })

    it('a second sync at once moves no audio, records nothing, and leaves the head as it was', async () => {
        const {studio, laptop} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        await edit(studio, KICK, 'kick, louder')
        await lab.sync(laptop)
        for (const machine of [laptop, studio, laptop, studio] as readonly LabMachine[]) {
            if (machine === studio) {
                await lab.sync(studio)
            }
            const [head, changes] = [await headOf(machine), await (await machine.open()).log()]
            const steps: unknown[] = []
            const report = await lab.sync(machine, {onProgress: step => steps.push(step)})
            expectDone(report)
            expect(report).toMatchObject({head, affected: 0, machines: [{audioFetched: 0, audioSent: 0}]})
            expect([steps, await headOf(machine), await (await machine.open()).log()]).toEqual([[], head, changes])
        }
    })
})
