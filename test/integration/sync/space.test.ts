/** The space on a disk where copies do not share their blocks: the sample folder takes as much again as the store. */
import fs from "node:fs"
import path from "node:path"
import {add, createSyncLab, doOn, expectDone, expectSame, FILES, KICK, outcomeOf, SyncLab} from "./sync-lab"
import {Contents, refusal} from "../manager/library-lab"
import {edit} from "../manager/twin-lab"
import {put, withProgram} from "./audio-lab"
import {join, leaving, noSharing, oldCopy} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"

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

const GIB = 1024 ** 3
/** Every file alone, so that what is there twice while it arrives is less than the folder needs. */
const limits = {transfer: {files: 1, bytes: 1024, idleS: 120}}
/** For a join alone. With the real free space of the disk, whatever other programs free at that moment looks like sharing on macOS. */
const JOINING = {runner: noSharing, freeBytes: leaving(2 ** 40), limits}
/** What a machine without shared blocks has, with so much more than 1 GiB free. */
const having = (more: number) => ({runner: noSharing, freeBytes: leaving(GIB + more), limits})

/** Has one machine know another that says that so much more than 1 GiB is free, and that its copies share nothing. */
async function connectTo(from: LabMachine, to: LabMachine, more: number): Promise<void> {
    const change = `s/"freeBytes":[0-9]*/"freeBytes":${GIB + more}/; s/"sharesBlocks":true/"sharesBlocks":false/`
    await lab.connect(from, withProgram(machines, to, `${to.name}-${more}`,
        `if [ "$2" = hello ]; then $real "$@" | sed '${change}'; else exec $real "$@"; fi`))
}

/** Two machines with one library and nothing to exchange. The laptop has a disk without shared blocks. */
async function joined(): Promise<{studio: LabMachine; laptop: LabMachine}> {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    await join(machines, laptop, studio, {}, JOINING)
    return {studio, laptop}
}

it('a join counts the copies in the sample folder, and says how much is needed and free', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    // 12 bytes of audio for the store, and 12 for the folder.
    const {report} = await join(machines, laptop, studio, {}, having(23))
    const {problem, audioFetched} = outcomeOf(report, studio)
    expect(audioFetched).toBe(0)
    for (const said of ['needs 24 bytes', '12 bytes of that', '1.1 GB are free']) {
        expect(problem).toContain(said)
    }
    expect(laptop.snapshot()).toEqual({})
    expectDone(await lab.sync(laptop, {}, having(24)))
    await expectSame(FILES, studio, laptop)
})

it('an older copy is not taken either if the folder would have no room', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    const audioFrom = oldCopy(laptop, {'a.wav': 'snare', 'b.wav': 'sub', 'c.wav': 'kick'})
    expect(await refusal(join(machines, laptop, studio, {audioFrom}, having(23))))
        .toMatchObject({code: 'NO_SPACE', message: expect.stringContaining('needs 24 bytes')})
    const {taken} = await join(machines, laptop, studio, {audioFrom}, having(24))
    expect(taken?.files).toBe(3)
    await expectSame(FILES, studio, laptop)
})

it('a sync counts what is stored and not yet placed too, and nothing that is in the folder already', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    await join(machines, laptop, studio, {}, having(0))
    put(laptop, ['snare', 'sub'])
    // 4 bytes to fetch, and 12 to place.
    const {problem} = outcomeOf(await lab.sync(laptop, {}, having(15)), studio)
    expect(problem).toContain('needs 16 bytes')
    // That has placed the two that were stored, so only the one that is fetched is left to place.
    expect(laptop.snapshot()).toEqual({'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'})
    expectDone(await lab.sync(laptop, {}, having(8)))
    await expectSame(FILES, studio, laptop)
})

it('a sync that is to fetch new audio counts each sample that has it', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    await join(machines, laptop, studio, {}, JOINING)
    await add(studio, 'Hats/open.wav', 'open')
    await add(studio, 'More/open.wav', 'open')
    expect(outcomeOf(await lab.sync(laptop, {}, having(11)), studio).problem).toContain('needs 12 bytes')
    expectDone(await lab.sync(laptop, {}, having(12)))
    await expectSame({...FILES, 'Hats/open.wav': 'open', 'More/open.wav': 'open'}, laptop)
})

it('a sync counts and fetches nothing that does not belong here', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    await join(machines, laptop, studio, {}, JOINING)
    await doOn(laptop, {kind: 'release', folders: ['Drums']})
    await add(studio, 'Drums/ride.wav', 'ride')
    await doOn(studio, {kind: 'move', from: 'Drums', to: 'Kit'})
    await add(studio, 'Hats/open.wav', 'open')
    // 4 bytes to fetch, and 4 to place.
    expect(outcomeOf(await lab.sync(laptop, {}, having(7)), studio).problem).toContain('needs 8 bytes')
    expectDone(await lab.sync(laptop, {}, having(8)))
    expect(laptop.isStored('ride')).toBe(false)
    expect(laptop.snapshot()).toEqual({'Bass/sub.wav': 'sub', 'Hats/open.wav': 'open'})
    expect(await (await laptop.open()).holding()).toEqual([{folder: 'Kit', held: false}])
})

it('a machine that audio is delivered to has room for its folder too, also for what was delivered and not placed before', async () => {
    const {studio, laptop} = await lab.pair()
    const connectWith = (more: number) => connectTo(studio, laptop, more)
    await add(studio, 'Hats/open.wav', 'open')
    await add(studio, 'More/open.wav', 'open')
    await connectWith(11)
    const refused = outcomeOf(await lab.sync(studio), laptop)
    expect([refused.audioSent, refused.problem]).toEqual([0, expect.stringContaining('needs 12 bytes')])
    expect(refused.problem).toContain(laptop.name)
    await connectWith(12)
    expect(outcomeOf(await lab.sync(studio), laptop)).toMatchObject({audioSent: 1, problem: null})

    await add(studio, 'Hats/closed.wav', 'closed')
    await connectWith(19)
    expect(outcomeOf(await lab.sync(studio), laptop).problem).toContain('needs 20 bytes')
    await connectWith(20)
    expect(outcomeOf(await lab.sync(studio), laptop)).toMatchObject({audioSent: 1, problem: null})
    // Its folder is its own: it is as it was until the laptop syncs.
    expect(laptop.snapshot()).toEqual(FILES)
    expect(fs.existsSync(path.join(laptop.data, 'store'))).toBe(true)
})

it('for a machine that audio is delivered to, only what belongs there is counted', async () => {
    const {studio, laptop} = await lab.pair()
    await doOn(laptop, {kind: 'release', folders: ['Drums']})
    await add(studio, 'Drums/ride.wav', 'ride')
    await add(studio, 'Bass/ride.wav', 'ride')
    await connectTo(studio, laptop, 7)
    expect(outcomeOf(await lab.sync(studio), laptop).problem).toContain('needs 8 bytes')
    await connectTo(studio, laptop, 8)
    expect(outcomeOf(await lab.sync(studio), laptop)).toMatchObject({audioSent: 1, problem: null})
})

describe('what the merge will not bring into the folder is not counted, though the other history still has it', () => {
    const {'Drums/snare.wav': _, 'Bass/sub.wav': sub, ...rest} = FILES
    it.each<[string, (laptop: LabMachine, studio: LabMachine) => Promise<unknown>, Contents]>([
        ['deleted here', async laptop => {
            await doOn(laptop, {kind: 'delete', path: 'Drums/snare.wav'})
            await doOn(laptop, {kind: 'delete', path: 'Bass/sub.wav'})
        }, rest],
        ['edited here', laptop => edit(laptop, KICK, 'kick, louder'), {...FILES, [KICK]: 'kick, louder'}],
        ['moved here', laptop => doOn(laptop, {kind: 'move', from: 'Bass', to: 'Low'}), {...rest, 'Drums/snare.wav': 'snare', 'Low/sub.wav': sub}],
        ['an edit undone here', async (laptop, studio) => {
            const change = await edit(studio, KICK, 'kick, louder')
            expectDone(await lab.sync(laptop))
            expect(laptop.read(KICK)).toBe('kick, louder')
            await doOn(laptop, {kind: 'undo', change})
        }, FILES],
    ])('%s', async (_name, work, files) => {
        const {studio, laptop} = await joined()
        await work(laptop, studio)
        await add(studio, 'Hats/open.wav', 'open')
        // The new file alone: 4 bytes to fetch, and 4 to place.
        expectDone(await lab.sync(laptop, {}, having(8)))
        expect(laptop.snapshot()).toEqual({...files, 'Hats/open.wav': 'open'})
    })

    it('nor for a machine that audio is delivered to', async () => {
        const {studio, laptop} = await lab.pair()
        await (await laptop.open()).setArchive(true)
        await edit(laptop, KICK, 'kick, louder')
        await doOn(laptop, {kind: 'delete', path: 'Drums/snare.wav'})
        // Its history is here then, and not merged before an archive gets its audio.
        expectDone(await lab.sync(laptop))
        await add(studio, 'Hats/open.wav', 'open')
        await connectTo(studio, laptop, 8)
        expect(outcomeOf(await lab.sync(studio), laptop)).toMatchObject({audioSent: 1, problem: null})
    })
})

describe('what the merge will bring is counted, also beside work of our own', () => {
    it.each<[string, (studio: LabMachine, laptop: LabMachine) => Promise<unknown>, number, string]>([
        // 16 bytes to fetch in two batches, and 16 to place, which is more than either batch.
        ['an edit made there', async studio => {
            await edit(studio, KICK, 'kick, louder')
            await add(studio, 'Hats/open.wav', 'open')
        }, 32, 'kick, louder'],
        // 4 bytes to fetch, and 4 to place, and 4 of the version that is stored here since the join.
        ['an older version restored there', async (studio, laptop) => {
            const change = await edit(studio, KICK, 'kick, louder')
            expectDone(await lab.sync(laptop))
            await doOn(studio, {kind: 'undo', change})
            await add(studio, 'Hats/open.wav', 'open')
        }, 12, 'kick'],
    ])('%s', async (_name, work, needed, kick) => {
        const {studio, laptop} = await joined()
        await work(studio, laptop)
        await doOn(laptop, {kind: 'move', from: 'Bass', to: 'Low'})
        const twin = lab.twin(laptop, 'twin')
        await lab.connect(twin, studio)
        expect(outcomeOf(await lab.sync(twin, {}, having(needed - 1)), studio).problem).toContain(`needs ${needed} bytes`)
        expectDone(await lab.sync(laptop, {}, having(needed)))
        expect(laptop.read(KICK)).toBe(kick)
    })
})
