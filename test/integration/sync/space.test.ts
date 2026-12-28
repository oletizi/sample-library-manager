/** The space on a disk where copies do not share their blocks: the sample folder takes as much again as the store. */
import fs from "node:fs"
import path from "node:path"
import {add, createSyncLab, expectDone, expectSame, FILES, outcomeOf, SyncLab} from "./sync-lab"
import {refusal} from "../manager/library-lab"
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
/** What a machine without shared blocks has, with so much more than 1 GiB free. */
const having = (more: number) => ({runner: noSharing, freeBytes: leaving(GIB + more), limits})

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
    await join(machines, laptop, studio, {}, {runner: noSharing, limits})
    await add(studio, 'Hats/open.wav', 'open')
    await add(studio, 'More/open.wav', 'open')
    expect(outcomeOf(await lab.sync(laptop, {}, having(11)), studio).problem).toContain('needs 12 bytes')
    expectDone(await lab.sync(laptop, {}, having(12)))
    await expectSame({...FILES, 'Hats/open.wav': 'open', 'More/open.wav': 'open'}, laptop)
})

it('a machine that audio is delivered to has room for its folder too, also for what was delivered and not placed before', async () => {
    const {studio, laptop} = await lab.pair()
    /** Has the laptop say that so much more than 1 GiB is free, and that its copies share nothing. */
    const connectWith = async (more: number): Promise<void> => {
        const name = `${laptop.name}-${more}`
        const change = `s/"freeBytes":[0-9]*/"freeBytes":${GIB + more}/; s/"sharesBlocks":true/"sharesBlocks":false/`
        const front: Pick<LabMachine, 'peer'> = withProgram(machines, laptop, name,
            `if [ "$2" = hello ]; then $real "$@" | sed '${change}'; else exec $real "$@"; fi`)
        await lab.connect(studio, front)
    }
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
