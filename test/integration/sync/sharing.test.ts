/** What `status` tells of other machines, in each state that a sample can be in. It asks nobody. */
import {CommandRunner} from "@/manager/process"
import {ManagerError} from "@/manager/errors"
import {Sharing} from "@/manager/sync/types"
import {release} from "../manager/holding-lab"
import {runner, stopped, stoppingAt} from "../manager/library-lab"
import {edit} from "../manager/twin-lab"
import {setArchive, withArchive} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {add, createSyncLab, doOn, headOf, KICK, lose, SyncLab} from "./sync-lab"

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

/** Refuses all that could reach another machine. */
const offline: CommandRunner = {
    run: async (command, args, options) => {
        if (['ssh', 'rsync'].includes(command) || ['fetch', 'push', 'ls-remote'].some(word => args.includes(word))) {
            throw new ManagerError('UNREACHABLE', `status ran ${command} ${args.join(' ')}`)
        }
        return runner.run(command, args, options)
    },
}

async function sharingOf(machine: LabMachine): Promise<Sharing> {
    return (await (await machine.open({runner: offline, ssh: ['/nowhere/ssh']})).status()).sharing
}

describe('what status tells of other machines', () => {
    it('knows nobody: all changes are unsent, and nothing is said of an archive', async () => {
        const studio = await lab.machine('studio')
        expect(await sharingOf(studio)).toEqual({
            unsent: 2, notArchived: null, canBeSent: [], missing: [], unmerged: [], machines: [], damagedList: null, archivedLists: [], stillLeaving: {files: 0, bytes: 0},
        })
    })

    it('local only: a change is unsent until another machine has accepted it, or one that has it has come from there', async () => {
        const {studio, laptop} = await lab.pair()
        await lab.sync(laptop)
        expect((await sharingOf(laptop)).unsent).toBe(0)
        await add(laptop, 'Hats/closed.wav', 'closed')
        await doOn(laptop, {kind: 'move', from: 'Bass', to: 'Low'})
        expect((await sharingOf(laptop)).unsent).toBe(2)
        await lab.sync(laptop)
        expect((await sharingOf(laptop)).unsent).toBe(0)

        // It was taken from here, and nothing was accepted by anybody.
        const other = await lab.pair()
        await add(other.laptop, 'Hats/open.wav', 'open')
        const attic = lab.twin(other.studio, 'attic')
        await lab.connect(attic, other.laptop)
        await lab.sync(attic)
        expect((await sharingOf(other.laptop)).unsent).toBe(0)
        expect((await sharingOf(studio)).unmerged).toEqual([expect.stringContaining('laptop')])
    })

    it('not archived, then archived: every version of a sample counts, also of one that is deleted, by its last path', async () => {
        const {studio, laptop} = await lab.pair()
        await (await studio.open()).setArchive(true)
        // It was no archive yet when it was connected.
        expect((await sharingOf(laptop)).notArchived).toBeNull()
        await lab.sync(laptop)
        expect((await sharingOf(laptop)).notArchived).toEqual([])
        await edit(laptop, KICK, 'kick, louder')
        await edit(laptop, KICK, 'kick')
        await add(laptop, 'Hats/open.wav', 'open')
        await doOn(laptop, {kind: 'move', from: 'Hats/open.wav', to: 'Hats/wide open.wav'})
        await doOn(laptop, {kind: 'delete', path: 'Hats/wide open.wav'})
        await doOn(laptop, {kind: 'move', from: KICK, to: 'Drums/bass.wav'})
        expect((await sharingOf(laptop)).notArchived).toEqual(['Drums/bass.wav', 'Hats/wide open.wav'])
        await lab.sync(laptop)
        expect((await sharingOf(laptop)).notArchived).toEqual([])
        // On the archive itself, its own store counts.
        await lab.sync(studio)
        expect((await sharingOf(studio)).notArchived).toEqual([])
        lose(studio, 'open')
        expect((await sharingOf(studio)).notArchived).toEqual(['Hats/wide open.wav'])
    })

    it('missing: live samples whose audio is not here; it is no matter of versions that were replaced', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        await edit(studio, KICK, 'kick, just right')
        await add(studio, 'Hats/open.wav', 'open')
        await (await laptop.open()).status()
        lose(studio, 'open')
        await lab.sync(laptop)
        expect((await sharingOf(laptop)).missing).toEqual(['Hats/open.wav'])
    })

    it('unmerged: what was delivered here, by the names of the machines, until a merge; also if that is interrupted', async () => {
        const {studio, laptop} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        await lab.sync(laptop)
        const {unmerged, unsent} = await sharingOf(studio)
        expect([unmerged, unsent]).toEqual([[laptop.name], 0])
        await stopped(lab.sync(studio, {}, stoppingAt('noted')))
        expect((await sharingOf(studio)).unmerged).toEqual([laptop.name])
        await lab.sync(studio)
        expect((await sharingOf(studio)).unmerged).toEqual([])
    })

    it('tells of each machine when it was last reached, and what was wrong the last time', async () => {
        const {studio, laptop} = await lab.pair()
        expect((await sharingOf(laptop)).machines).toEqual([{
            ...studio.peer, machine: {id: studio.id, name: 'studio', archive: false}, lastSync: null, delivered: null, applied: false, problem: null,
        }])
        const at = new Date('2026-03-05T10:00:00Z')
        await lab.sync(laptop, {}, {now: () => at})
        expect((await sharingOf(laptop)).machines)
            .toMatchObject([{lastSync: at.toISOString(), delivered: await headOf(laptop), problem: null}])

        const broken = machines.script(studio.name, 'echo broken >&2; exit 3')
        expect(broken).toBe(studio.peer.program)
        await lab.sync(laptop, {}, {now: () => new Date('2026-03-06T10:00:00Z')})
        expect((await sharingOf(laptop)).machines)
            .toMatchObject([{lastSync: at.toISOString(), delivered: await headOf(laptop), problem: expect.stringContaining('broken')}])
    })
})

it('not archived, and not here: status does not advise a sync that cannot help, and says which one does', async () => {
    const {studio, laptop} = await withArchive(lab)
    const desk = lab.twin(studio, 'desk')
    await setArchive(desk, false)
    await lab.connect(desk, laptop)
    await doOn(laptop, release('Drums'))
    await lab.sync(laptop)
    await add(desk, 'Drums/fresh.wav', 'fresh')
    await lab.sync(desk)
    await lab.sync(laptop)

    // It came to this machine as a record alone, and nothing that is typed here brings its audio to the archive.
    expect(await sharingOf(laptop)).toMatchObject({notArchived: ['Drums/fresh.wav'], canBeSent: []})
    const {out} = await lab.cli(laptop, 'status')
    expect(out).toMatch(/this machine has not got that audio[^]*sync that one with an archive \(1\):\n {2}Drums\/fresh\.wav/)
    expect(out).not.toContain('to exchange them')
    await add(laptop, 'Bass/deep.wav', 'deep')
    expect(await sharingOf(laptop)).toMatchObject({notArchived: ['Bass/deep.wav', 'Drums/fresh.wav'], canBeSent: ['Bass/deep.wav']})
    expect((await lab.cli(laptop, 'status')).out).toMatch(/to exchange them, run: sample-library sync \(1\):\n {2}Bass\/deep\.wav/)

    // What is said helps.
    await lab.connect(desk, studio)
    await lab.sync(desk)
    await lab.sync(laptop)
    expect(await sharingOf(laptop)).toMatchObject({notArchived: [], canBeSent: []})
})
