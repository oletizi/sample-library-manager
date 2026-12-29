/** Files that other programs leave beside samples stay on their machine, and samples with such names are synced as any other. */
import fs from "node:fs"
import path from "node:path"
import {LEFT, putIn, recordAs} from "../manager/skipped-lab"
import {CLEAN, edit} from "../manager/twin-lab"
import {join} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, expectDone, FILES, KICK, SyncLab} from "./sync-lab"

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

const leftOn = (machine: LabMachine) => Object.fromEntries(Object.entries(machine.snapshot()).filter(([name]) => name in LEFT))

it('skipped files stay byte for byte where they are, and go to no other machine', async () => {
    const {studio, laptop} = await lab.pair()
    putIn(laptop)
    await edit(studio, KICK, 'louder')
    await doOn(studio, {kind: 'delete', path: 'Drums/snare.wav'})
    expectDone(await lab.sync(laptop))
    expect(laptop.read(KICK)).toBe('louder')
    await doOn(studio, {kind: 'move', from: 'Drums', to: 'Percussion'})
    expectDone(await lab.sync(laptop))
    expect(laptop.has(KICK)).toBe(false)
    expect(leftOn(laptop)).toEqual(LEFT)
    await lab.sync(studio)
    expect(leftOn(studio)).toEqual({})
    expect((await (await laptop.open()).status()).scan).toEqual(CLEAN)
})

it('a sample recorded under a name on the list goes on being followed on every machine', async () => {
    const {studio, laptop} = await lab.pair()
    const [asd, inside] = ['Drums/kick.asd', 'PAResources/sub.wav']
    await recordAs(studio, KICK, asd)
    await recordAs(studio, 'Bass/sub.wav', inside)
    await (await studio.open()).finishPending()
    expectDone(await lab.sync(laptop))
    expect([laptop.read(asd), laptop.read(inside)]).toEqual(['kick', 'sub'])
    await edit(laptop, asd, 'louder')
    await edit(laptop, inside, 'deeper')
    expectDone(await lab.sync(laptop))
    expectDone(await lab.sync(studio))
    for (const machine of [studio, laptop]) {
        expect(machine.snapshot()).toEqual({[asd]: 'louder', 'Drums/snare.wav': 'snare', [inside]: 'deeper'})
        expect(await (await machine.open()).status()).toMatchObject({scan: CLEAN, waiting: [], pending: false})
    }
})

it('join takes an old folder with skipped files, reads none of them, and joins into a folder that has nothing else', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.newcomer('laptop')
    const old = path.join(laptop.root, 'outside', 'old')
    // As long as what is needed, so that only its name can keep it from being read.
    Object.entries({...FILES, 'Drums/._kick.wav': 'KICK'}).forEach(([name, content]) => laptop.writeOutside(path.join('old', name), content))
    fs.chmodSync(path.join(old, 'Drums/._kick.wav'), 0)
    const own = {'PAResources/a.png': 'art', '._x': 'attributes', 'x.wav.asd': 'warp'}
    putIn(laptop, own)
    const {taken, report} = await join(machines, laptop, studio, {audioFrom: old})
    expect(taken).toMatchObject({files: 3, unreadable: []})
    expect(report.missing).toEqual([])
    expect(laptop.snapshot()).toEqual({...FILES, ...own})
})
