/** What reaches the machine that keeps every version, and what reaches the others. */
import {outcomeOf, add, ALL_DONE, changePeer, createSyncLab, doOn, expectDone, expectSame, FILES, KICK, lose, SyncLab} from "./sync-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {edit} from "../manager/twin-lab"
import {hashOf} from "../manager/sample-folder"
import {stoppingAt} from "../manager/library-lab"
import {put} from "./audio-lab"
import {cliWith} from "./join-lab"
import {NOT_LISTENING} from "./ssh-lab"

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

const VERSIONS = ['kick, louder', 'kick, much louder', 'kick, just right']
const [LOUDER, MUCH_LOUDER, RIGHT] = VERSIONS

/** Replaces versions, and adds a sample and deletes it, all without a sync. */
async function workOffline(machine: LabMachine): Promise<void> {
    for (const version of VERSIONS) {
        await edit(machine, KICK, version)
    }
    await add(machine, 'Hats/open.wav', 'open')
    await doOn(machine, {kind: 'delete', path: 'Hats/open.wav'})
}

const storedOf = (machine: LabMachine, texts: readonly string[]): readonly string[] => texts.filter(text => machine.isStored(text))
const archive = async (machine: LabMachine): Promise<void> => (await machine.open()).setArchive(true)

describe('an archive', () => {
    it('versions made and replaced offline reach the archive', async () => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        await workOffline(laptop)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(outcomeOf(report, studio).audioSent).toBe(4)
        expect(storedOf(studio, [...VERSIONS, 'open'])).toEqual([...VERSIONS, 'open'])
        expect((await (await laptop.open()).status()).sharing.notArchived).toEqual([])
    })

    it('it has them before anything is merged, so also if the sync fails there', async () => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        await lab.connect(laptop, studio)
        await workOffline(laptop)
        await add(studio, 'Hats/closed.wav', 'closed')
        const {code} = await cliWith(machines, laptop, stoppingAt('committed'), 'sync')
        expect(code).not.toBe(0)
        expect(laptop.has('Hats/closed.wav')).toBe(false)
        expect(storedOf(studio, [...VERSIONS, 'open'])).toEqual([...VERSIONS, 'open'])
        expectDone(await lab.sync(laptop))
        await expectSame({...FILES, [KICK]: RIGHT, 'Hats/closed.wav': 'closed'}, laptop)
    })

    it('an archive that connects gets them too: replaced versions and deleted samples, and its check is ok, though the other never ran sync', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await archive(studio)
        await lab.connect(studio, laptop)
        await workOffline(laptop)
        expectDone(await lab.sync(studio))
        expect(storedOf(studio, [...VERSIONS, 'open'])).toEqual([...VERSIONS, 'open'])
        expect(await (await studio.open()).check()).toMatchObject({ok: true, missing: [], oldVersions: []})
        await expectSame({...FILES, [KICK]: RIGHT}, studio, laptop)
    })

    it('an archive tells which old versions no machine in reach has, exits with 4, and gets them once one that has them is reached', async () => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        await edit(laptop, KICK, LOUDER)
        const attic = lab.twin(laptop, 'attic')
        await edit(laptop, KICK, RIGHT)
        lose(laptop, LOUDER)
        const {code, out} = await lab.cli(studio, 'sync', '--json')
        expect([code, JSON.parse(out)]).toEqual([4, expect.objectContaining({missing: [], missingOldVersions: [hashOf(LOUDER)]})])
        expect(JSON.parse(out).machines).toMatchObject([ALL_DONE])
        const library = await studio.open()
        expect(await library.check()).toMatchObject({ok: false, missing: [], oldVersions: [hashOf(LOUDER)]})
        expect((await library.status()).sharing.notArchived).toEqual([KICK])

        await lab.connect(studio, attic)
        const later = await lab.cli(studio, 'sync', '--json')
        expect([later.code, JSON.parse(later.out).missingOldVersions]).toEqual([0, []])
        expect(studio.isStored(LOUDER)).toBe(true)
        expect((await library.status()).sharing.notArchived).toEqual([])
    })

    it('an old version received from a third machine is fetched from whichever machine has it', async () => {
        const studio = await lab.machine('studio')
        const [laptop, attic] = [lab.twin(studio, 'laptop'), lab.twin(studio, 'attic')]
        await archive(studio)
        await lab.connect(studio, attic, laptop)
        await edit(laptop, KICK, LOUDER)
        await edit(laptop, KICK, RIGHT)
        // The history comes from the laptop alone, and the audio of its old version from the attic alone.
        lose(laptop, LOUDER)
        put(attic, [LOUDER])
        const report = await lab.sync(studio)
        expectDone(report)
        expect([outcomeOf(report, laptop).audioFetched, outcomeOf(report, attic).audioFetched]).toEqual([1, 1])
        expect(storedOf(studio, [LOUDER, RIGHT])).toEqual([LOUDER, RIGHT])
    })

    it('sends a machine that is no archive only the audio of live samples; --all-versions fetches the rest', async () => {
        const {studio, laptop} = await lab.pair()
        await workOffline(laptop)
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(outcomeOf(report, studio).audioSent).toBe(1)
        expect(storedOf(studio, [...VERSIONS, 'open'])).toEqual([RIGHT])
        expectDone(await lab.sync(studio))
        expect(storedOf(studio, [...VERSIONS, 'open'])).toEqual([RIGHT])
        // Not everything is here, and on such a machine that is as it should be.
        const checked = await (await studio.open()).check()
        expect(checked).toMatchObject({ok: true, missing: []})
        expect([...checked.oldVersions].sort()).toEqual([LOUDER, MUCH_LOUDER, 'open'].map(hashOf).sort())

        const all = await lab.sync(studio, {allVersions: true})
        expectDone(all)
        expect(outcomeOf(all, laptop).audioFetched).toBe(3)
        expect(storedOf(studio, [...VERSIONS, 'open'])).toEqual([...VERSIONS, 'open'])
    })

    it('unreachable archive: history is exchanged with the others, and status tells what is not archived', async () => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        const attic = lab.twin(laptop, 'attic')
        await lab.connect(laptop, attic)
        expectDone(await lab.sync(laptop))
        const {address} = studio.peer
        await changePeer(laptop, studio, {address: NOT_LISTENING})
        await add(laptop, 'Hats/closed.wav', 'closed')
        await edit(attic, KICK, LOUDER)
        const report = await lab.sync(laptop)
        expect(outcomeOf(report, {name: NOT_LISTENING})).toMatchObject({reached: false, problem: expect.any(String)})
        expect(outcomeOf(report, attic)).toMatchObject(ALL_DONE)
        expect((await (await laptop.open()).status()).sharing)
            .toMatchObject({notArchived: [KICK, 'Hats/closed.wav'], missing: [], unsent: 0})

        await changePeer(laptop, studio, {address})
        expectDone(await lab.sync(laptop))
        expect((await (await laptop.open()).status()).sharing.notArchived).toEqual([])
        expect(storedOf(studio, ['closed', LOUDER])).toEqual(['closed', LOUDER])
    })
})
