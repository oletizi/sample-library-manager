/** What a sync does with audio that came from an older copy. */
import {bringIn, forget, oldFolder} from "../manager/import-lab"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"
import {add, createSyncLab, expectDone, FILES, KICK, outcomeOf, SyncLab} from "./sync-lab"
import {edit, mergeOnly} from "../manager/twin-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(() => machines?.cleanUp())

it('audio stored that way reaches the archive with the next sync', async () => {
    const {studio, laptop} = await lab.pair()
    await edit(laptop, KICK, 'kick, better')
    // Only the older copy has the first version still.
    forget(laptop, 'kick')
    forget(studio, 'kick')
    await (await studio.open()).setArchive(true)
    await lab.sync(laptop)
    const library = await laptop.open()
    expect((await library.status()).sharing.notArchived).toEqual([KICK])
    const old = oldFolder(laptop, {[KICK]: 'kick', 'Bass/sub.wav': 'sub'})
    expect(await bringIn(library, old)).toMatchObject({affected: 0, comparison: {older: [KICK], allHeld: true, notArchived: 1}})
    const report = await lab.sync(laptop)
    expectDone(report)
    expect(outcomeOf(report, studio).audioSent).toBe(1)
    expect(studio.isStored('kick')).toBe(true)
    expect(await bringIn(library, old)).toMatchObject({comparison: {allHeld: true, notArchived: 0}})
})

it('samples whose audio an import has stored get their files with the next sync, though nothing arrives, and status is true in between', async () => {
    const {studio, laptop} = await lab.pair()
    await add(studio, 'Hats/open.wav', 'open')
    // The history alone, as if no machine had the audio.
    forget(studio, 'open')
    await mergeOnly(laptop, studio)
    laptop.remove('Bass/sub.wav')
    laptop.write('Drums/snare.wav', 'by hand')
    const library = await laptop.open()
    expect(await library.status()).toMatchObject({waiting: ['Hats/open.wav'], sharing: {missing: ['Hats/open.wav']}, scan: {missing: ['Bass/sub.wav']}})

    const old = oldFolder(laptop, {'Hats/open.wav': 'open'})
    const before = laptop.snapshot()
    const {code, out} = await lab.cli(laptop, 'import', old)
    expect(code).toBe(0)
    const [preview, after] = [out.slice(0, out.indexOf('Nothing was recorded')), out.slice(out.indexOf('Nothing was recorded'))]
    for (const said of [preview, after]) {
        expect(said).toMatch(/get their files with the next sync or recorded change \(1\):\n {2}Hats\/open.wav/)
        expect(said).toMatch(/by hand, and that come back then too.*sample-library rm \(1\):\n {2}Bass\/sub.wav/)
    }
    expect(laptop.snapshot()).toEqual(before)
    // It waits, but not for its audio.
    expect(await library.status()).toMatchObject(
        {waiting: ['Hats/open.wav'], sharing: {missing: []}, scan: {missing: ['Bass/sub.wav'], edited: [{path: 'Drums/snare.wav'}]}, pending: false})

    const report = await lab.sync(laptop)
    expect(outcomeOf(report, studio)).toMatchObject({problem: null, audioFetched: 0})
    expect(laptop.snapshot()).toEqual({...FILES, 'Hats/open.wav': 'open', 'Drums/snare.wav': 'by hand'})
    expect(await library.status()).toMatchObject({waiting: [], sharing: {missing: []}, scan: {missing: []}})
})

it('a sample that is deleted, as the message says, stays removed', async () => {
    const {studio, laptop} = await lab.pair()
    laptop.remove('Bass/sub.wav')
    expect((await lab.cli(laptop, 'rm', 'Bass/sub.wav')).code).toBe(0)
    await lab.sync(laptop)
    expect(laptop.has('Bass/sub.wav')).toBe(false)
    expect(studio.has(KICK)).toBe(true)
})
