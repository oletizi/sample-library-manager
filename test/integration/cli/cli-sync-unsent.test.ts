/** What a sync says of what it did not send: files that are not recorded, and all of it if no other machine is connected. */
import fs from "node:fs"
import path from "node:path"
import {syncLines} from "@/cli/sync-lines"
import {SyncReport, Unrecorded} from "@/manager/sync/types"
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
afterEach(() => jest.restoreAllMocks())

const NONE: Unrecorded = {files: [], unreadable: [], unsupported: [], problem: null}

async function reportOf(machine: LabMachine): Promise<{code: number; report: SyncReport}> {
    const {code, out} = await lab.cli(machine, 'sync', '--json')
    return {code, report: JSON.parse(out)}
}

describe('files that are not recorded', () => {
    it('are counted, with what to do, and the sync ends with 0 all the same; once recorded they are sent', async () => {
        const {laptop, studio} = await lab.pair()
        laptop.write(KICK, 'kick, louder')
        laptop.write('Hats/new.wav', 'new')
        const {code, out} = await lab.cli(laptop, 'sync')
        expect(code).toBe(0)
        expect(out).toMatch(/2 new or edited files.*are not recorded.*not sent\.\n.*sample-library status/)
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {unrecorded: {...NONE, files: [KICK, 'Hats/new.wav']}}})
        expect(studio.isStored('new')).toBe(false)
        expect((await lab.cli(laptop, 'record')).code).toBe(0)
        const later = await lab.cli(laptop, 'sync')
        expect([later.code, later.out]).toEqual([0, expect.not.stringContaining('not recorded')])
        expect(studio.isStored('new')).toBe(true)
    })

    it('one is told of in the singular, and none that another program left or that the sync itself brought', async () => {
        const {laptop, studio} = await lab.pair()
        await add(studio, 'Hats/open.wav', 'open')
        laptop.write('Drums/._kick.wav', 'a leftover')
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {affected: 1, unrecorded: NONE}})
        laptop.write('Hats/new.wav', 'new')
        expect((await lab.cli(laptop, 'sync')).out).toMatch(/1 new or edited file .*is not recorded/)
    })

    it('a file that was removed by hand is none: its audio is stored', async () => {
        const {laptop} = await lab.pair()
        laptop.remove(KICK)
        expect(await reportOf(laptop)).toMatchObject({code: 0, report: {unrecorded: NONE}})
        expect(laptop.isStored('kick')).toBe(true)
    })

    it('those that cannot be read, or not be recorded, are told of too', async () => {
        const {laptop} = await lab.pair()
        laptop.write('Hats/closed.wav', 'closed')
        fs.chmodSync(path.join(laptop.folder, 'Hats/closed.wav'), 0)
        fs.symlinkSync('kick.wav', path.join(laptop.folder, 'Drums/link.wav'))
        const {code, out} = await lab.cli(laptop, 'sync')
        expect(code).toBe(0)
        expect(out).toMatch(/1 file or folder in the folder cannot be read/)
        expect(out).toMatch(/1 file, folder or link in the folder cannot be recorded/)
        expect(out).toContain('sample-library status')
    })

    it.each([
        ['an edited file that is gone when it is read', KICK, 'ENOENT', {...NONE, unreadable: [KICK]}, /cannot be read/],
        ['trouble of another kind', KICK, 'EMFILE', {...NONE, problem: 'no luck'}, /could not be found out.*no luck/],
    ])('%s does not keep back what is recorded', async (_, name, code, unrecorded, said) => {
        const {laptop, studio} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        laptop.write(name, 'kick, louder')
        const real = fs.createReadStream
        const file = path.join(laptop.folder, name)
        jest.spyOn(fs, 'createReadStream').mockImplementation((from, options) => {
            if (from === file) {
                throw Object.assign(new Error('no luck'), {code})
            }
            return real(from, options)
        })
        const report = await lab.sync(laptop)
        expect(report).toMatchObject({unrecorded, machines: [{problem: null, delivered: true}]})
        expect(syncLines(report).join('\n')).toMatch(said)
        expect(studio.isStored('closed')).toBe(true)
    })
})

describe('no other machine is connected', () => {
    it('says that nothing was sent and how to connect one, and ends with 4', async () => {
        const studio = await lab.machine('studio')
        const {code, out} = await lab.cli(studio, 'sync')
        expect([code, out]).toEqual([4, expect.stringMatching(/^Nothing was sent, as no other machine is connected.*sample-library connect <address>/)])
        expect(await reportOf(studio)).toMatchObject({code: 4, report: {machines: []}})
    })

    it('does so also where others have synced with this one: what they sent is taken in, but what they have is not known', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await lab.connect(laptop, studio)
        await add(laptop, 'Hats/closed.wav', 'closed')
        await lab.sync(laptop)
        const {code, out} = await lab.cli(studio, 'sync')
        expect([code, out]).toEqual([4, expect.stringMatching(/^Nothing was sent[^]*1 sample changed here/)])
        expect(studio.read('Hats/closed.wav')).toBe('closed')
        await lab.connect(studio, laptop)
        const later = await lab.cli(studio, 'sync')
        expect([later.code, later.out]).toEqual([0, expect.not.stringContaining('Nothing was sent')])
    })

    it('says so also if something from a machine that is not connected cannot be merged', () => {
        const stranger = {
            name: 'attic', address: '', reached: false, problem: 'What was received from it cannot be merged', note: null,
            audioFetched: 0, audioSent: 0, audioUnconfirmed: 0, received: false, delivered: false, applied: false,
        }
        const [released, stillLeaving] = [{files: 0, bytes: 0}, {files: 0, bytes: 0}]
        const report = {
            head: '', affected: 0, missing: [], missingOldVersions: [], kept: [], damagedList: null, unrecorded: NONE, released, stillLeaving, notConfirmed: [], notRemoved: [], unsettledRules: null,
        }
        expect(syncLines({...report, machines: [stranger]}).join('\n')).toMatch(/^Nothing was sent[^]*attic: not reached.*cannot be merged/)
        expect(syncLines({...report, machines: [stranger, {...stranger, address: 'studio'}]}).join('\n')).not.toContain('Nothing was sent')
    })
})
