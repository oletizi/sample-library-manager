/** What a sync says of what it did not send: files that are not recorded, and all of it if no other machine is connected. */
import {SyncReport} from "@/manager/sync/types"
import {LAB_TIMEOUT, LabMachine, createMachineLab, MachineLab} from "../sync/machine-lab"
import {add, createSyncLab, KICK, SyncLab} from "../sync/sync-lab"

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

async function reportOf(machine: LabMachine): Promise<{code: number; report: SyncReport}> {
    const {code, out} = await lab.cli(machine, 'sync', '--json')
    return {code, report: JSON.parse(out)}
}

describe('files that are not recorded', () => {
    it('are counted, with what to do, and the sync ends with 0 all the same; once recorded they are sent', async () => {
        const {laptop, studio} = await lab.pair()
        await lab.sync(laptop)
        laptop.write(KICK, 'kick, louder')
        laptop.write('Hats/new.wav', 'new')
        const {code, out} = await lab.cli(laptop, 'sync')
        expect(code).toBe(0)
        expect(out).toMatch(/2 new or edited files.*not recorded.*not sent.*sample-library status/)
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {unrecorded: [KICK, 'Hats/new.wav']}})
        expect(studio.isStored('new')).toBe(false)
        expect((await lab.cli(laptop, 'record')).out).not.toBe('')
        laptop.write('Hats/new.wav', 'new')
        const later = await lab.cli(laptop, 'sync')
        expect([later.code, later.out]).toEqual([0, expect.not.stringContaining('not recorded')])
        expect(studio.isStored('new')).toBe(true)
    })

    it('one is told of in the singular, and none that another program left or that the sync itself brought', async () => {
        const {laptop, studio} = await lab.pair()
        await add(studio, 'Hats/open.wav', 'open')
        laptop.write('Drums/._kick.wav', 'a leftover')
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {affected: 1, unrecorded: []}})
        laptop.write('Hats/new.wav', 'new')
        expect((await lab.cli(laptop, 'sync')).out).toMatch(/1 new or edited file .*is not recorded/)
    })

    it('a file that was removed by hand is none: nothing of it is lost', async () => {
        const {laptop} = await lab.pair()
        laptop.remove(KICK)
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {unrecorded: []}})
    })
})

describe('no other machine is connected', () => {
    it('says that nothing was sent and how to connect one, and ends with 4', async () => {
        const studio = await lab.machine('studio')
        const {code, out} = await lab.cli(studio, 'sync')
        expect(code).toBe(4)
        expect(out).toMatch(/^Nothing was sent, as no other machine is connected\. 2 changes .*sample-library connect <address>/)
        expect(await reportOf(studio)).toMatchObject({code: 4, report: {machines: [], unsent: 2}})
    })

    it('ends with 0 on a machine that others sync with, as long as they have all that is recorded there', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await lab.connect(laptop, studio)
        await add(laptop, 'Hats/closed.wav', 'closed')
        await lab.sync(laptop)
        const {code, out} = await lab.cli(studio, 'sync')
        expect([code, out]).toEqual([0, expect.stringContaining('1 sample changed here')])
        expect(out).not.toContain('Nothing was sent')
        expect(out).toContain('have everything that is recorded here')

        await add(studio, 'Hats/open.wav', 'open')
        expect(await reportOf(studio)).toMatchObject({code: 4, report: {unsent: 1}})
        // Fetched from here, by the other one.
        await lab.sync(laptop)
        expect(await reportOf(studio)).toMatchObject({code: 0, report: {unsent: 0}})
    })

    it('counts what no other machine has also if some are connected', async () => {
        const {laptop} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {unsent: 0}})
    })
})
