/** Letting go of stored audio that nothing on this machine needs, once an archive has proved that it has it. */
import fs from "node:fs"
import path from "node:path"
import {hold, release} from "../manager/holding-lab"
import {edit} from "../manager/twin-lab"
import {overwrite, put, storedAt} from "./audio-lab"
import {
    amountOf, NONE, setArchive, storedOf, syncAgreed, typedOn, whileReading, withArchive, withoutDrums,
} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"
import {add, createSyncLab, doOn, expectDone, FILES, KICK, outcomeOf, SyncLab} from "./sync-lab"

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
const ALL = ['kick', 'snare', 'sub']

it('a sync with the archive lets go of a released folder, and says how much space that was', async () => {
    const {studio, laptop} = await withoutDrums(lab)
    const waiting = await lab.cli(laptop, 'status')
    expect(waiting.out).toMatch(/2 files of audio \(9 bytes\) .*still take up space.*sample-library sync/)
    const {code, out} = await lab.cli(laptop, 'sync')
    expect([code, out]).toEqual([0, expect.stringMatching(/^2 files of audio \(9 bytes\) .*were removed/m)])
    expect(out).not.toContain('still take up space')
    expect([storedOf(laptop, ...ALL), storedOf(studio, ...ALL)]).toEqual([['sub'], ALL])
    expect((await lab.cli(laptop, 'status')).out).not.toContain('still take up space')

    const again = await syncAgreed(lab, laptop)
    expectDone(again)
    expect(again).toMatchObject({released: NONE, stillLeaving: NONE, notConfirmed: []})
    expect(await lab.cli(laptop, 'check')).toMatchObject({code: 0})
})

it('without an archive in reach nothing goes; sync and status say how much is waiting, and the exit code does not change for it', async () => {
    const {studio, laptop} = await lab.pair()
    await doOn(laptop, release('Drums'))
    const report = await syncAgreed(lab, laptop)
    expect(report).toMatchObject({released: NONE, stillLeaving: amountOf('kick', 'snare'), notConfirmed: []})
    const {code, out} = await lab.cli(laptop, 'sync')
    expect([code, out]).toEqual([0, expect.stringMatching(/2 files of audio \(9 bytes\) .*still take up space/)])
    expect(storedOf(laptop, ...ALL)).toEqual(ALL)

    // An archive that is known, but not reached, is a problem of its own.
    await setArchive(studio, true)
    await lab.connect(laptop, studio)
    fs.renameSync(studio.peer.program, `${studio.peer.program}.away`)
    const unreached = await syncAgreed(lab, laptop)
    expect(unreached).toMatchObject({released: NONE, stillLeaving: amountOf('kick', 'snare'), notConfirmed: [], machines: [{reached: false}]})
    expect(storedOf(laptop, ...ALL)).toEqual(ALL)
})

it('nothing goes that the archive has damaged, and the sync names those samples', async () => {
    const {studio, laptop} = await withoutDrums(lab)
    await doOn(laptop, {kind: 'delete', path: 'Drums/snare.wav'})
    overwrite(storedAt(studio, 'kick'), '#ick')
    const {code, out} = await lab.cli(laptop, 'sync', '--json')
    expect([code, JSON.parse(out)]).toEqual([0, expect.objectContaining(
        {released: amountOf('snare'), stillLeaving: amountOf('kick'), notConfirmed: [KICK]})])
    expect(storedOf(laptop, ...ALL)).toEqual(['kick', 'sub'])

    // The archive has noted that, so it gets our sound copy now, and only then does that go here.
    const next = await syncAgreed(lab, laptop)
    expect(next).toMatchObject({released: amountOf('kick'), stillLeaving: NONE, notConfirmed: []})
    expect([storedOf(laptop, ...ALL), fs.readFileSync(storedAt(studio, 'kick'), 'utf8')]).toEqual([['sub'], 'kick'])
})

it('a sound that a held sample has too stays, as does one that a held sample had before', async () => {
    const {laptop} = await withArchive(lab, {...FILES, 'Bass/same.wav': 'kick', 'Bass/old.wav': 'snare', 'Drums/ride.wav': 'ride'})
    await edit(laptop, 'Bass/old.wav', 'something new')
    await doOn(laptop, release('Drums'))
    const report = await syncAgreed(lab, laptop)
    // What stays for them counts as not held, and not as waiting to go.
    expect(report).toMatchObject({released: amountOf('ride'), stillLeaving: NONE, notConfirmed: []})
    expect(storedOf(laptop, 'kick', 'snare', 'ride')).toEqual(['kick', 'snare'])
    expect((await (await laptop.open()).status()).notHeld.samples).toBe(3)
})

it('an older version of a held sample stays, though a released one has a record of the same text, so that an undo works at once', async () => {
    const {laptop} = await withArchive(lab)
    await edit(laptop, KICK, 'kick two')
    const change = await (await laptop.journal()).head()
    await doOn(laptop, {kind: 'move', from: KICK, to: 'Keep/kick.wav'})
    await add(laptop, KICK, 'kick')
    await doOn(laptop, release('Drums'))
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('snare'), stillLeaving: NONE})
    expect(storedOf(laptop, 'kick', 'kick two')).toEqual(['kick', 'kick two'])
    await doOn(laptop, {kind: 'undo', change})
    expect(laptop.read('Keep/kick.wav')).toBe('kick')
})

it('all versions of released samples go, also of deleted ones', async () => {
    const {laptop} = await withArchive(lab)
    await edit(laptop, KICK, 'kick, louder')
    for (const folder of ['Drums', 'Bass']) {
        await add(laptop, `${folder}/gone.wav`, `gone from ${folder}`)
        await edit(laptop, `${folder}/gone.wav`, `gone from ${folder}, later`)
        await doOn(laptop, {kind: 'delete', path: `${folder}/gone.wav`})
    }
    await doOn(laptop, release('Drums'))
    const [away, here] = [['kick', 'kick, louder', 'snare', 'gone from Drums', 'gone from Drums, later'],
        ['sub', 'gone from Bass', 'gone from Bass, later']]
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf(...away), stillLeaving: NONE})
    expect(storedOf(laptop, ...away, ...here)).toEqual(here)
})

it('the audio of a file that was kept in the folder stays', async () => {
    const {laptop} = await withArchive(lab, {...FILES, 'Drums/Locked/ride.wav': 'ride'})
    const locked = path.join(laptop.folder, 'Drums/Locked')
    fs.chmodSync(locked, 0o555)
    try {
        await doOn(laptop, release('Drums'))
        const report = await syncAgreed(lab, laptop)
        expect(report).toMatchObject({released: amountOf('kick', 'snare'), stillLeaving: NONE, kept: ['Drums/Locked/ride.wav']})
        expect([laptop.read('Drums/Locked/ride.wav'), storedOf(laptop, 'ride')]).toEqual(['ride', ['ride']])
    } finally {
        fs.chmodSync(locked, 0o755)
    }
    // Once the file can leave, its audio goes with the same sync.
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('ride'), kept: []})
    expect([laptop.has('Drums/Locked/ride.wav'), storedOf(laptop, 'ride')]).toEqual([false, []])
})

it('stored audio that the history does not know stays', async () => {
    const {studio, laptop} = await withoutDrums(lab)
    put(laptop, ['nobody knows'])
    put(studio, ['nobody knows'])
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('kick', 'snare'), stillLeaving: NONE})
    expect(storedOf(laptop, 'nobody knows')).toEqual(['nobody knows'])
})

it('a folder held again while the archive reads: nothing of it goes', async () => {
    const {studio, laptop} = await withoutDrums(lab, {...FILES, 'Keys/organ.wav': 'organ'})
    await doOn(laptop, release('Keys'))
    await whileReading(machines, lab, laptop, studio, typedOn(laptop, 'hold', 'Drums'))
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('organ'), stillLeaving: NONE, notConfirmed: []})
    expect(storedOf(laptop, ...ALL, 'organ')).toEqual(ALL)
    expect(laptop.snapshot()).toEqual(FILES)
})

it('a sample moved out of a held folder by another machine leaves the store in the same sync', async () => {
    const {studio, laptop} = await withoutDrums(lab)
    await syncAgreed(lab, laptop)
    await doOn(studio, {kind: 'move', from: SUB, to: 'Drums/sub.wav'})
    const report = await syncAgreed(lab, laptop)
    expectDone(report)
    expect(report).toMatchObject({affected: 1, released: amountOf('sub'), stillLeaving: NONE})
    expect([laptop.snapshot(), storedOf(laptop, ...ALL)]).toEqual([{}, []])
})

it('hold after that fetches it again, byte for byte', async () => {
    const {studio, laptop} = await withoutDrums(lab)
    await syncAgreed(lab, laptop)
    await doOn(laptop, hold('Drums'))
    const report = await syncAgreed(lab, laptop)
    expectDone(report)
    expect([outcomeOf(report, studio).audioFetched, laptop.snapshot(), laptop.isStored('kick'), laptop.isStored('snare')])
        .toEqual([2, FILES, true, true])
    expect(report).toMatchObject({released: NONE, stillLeaving: NONE})
})

it('an archive and a machine without rules never drop anything', async () => {
    const {studio, laptop} = await withArchive(lab)
    await edit(laptop, KICK, 'kick, louder')
    await doOn(laptop, {kind: 'delete', path: SUB})
    const every = [...ALL, 'kick, louder']
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: NONE, stillLeaving: NONE})
    expect(storedOf(laptop, ...every)).toEqual(every)

    // Such a machine cannot become an archive, but its file could say so. Then that is what counts.
    await doOn(laptop, release('Drums'))
    const file = path.join(laptop.data, 'machine.json')
    overwrite(file, fs.readFileSync(file, 'utf8').replace('"archive":false', '"archive":true'))
    expect((await (await laptop.open()).machine()).archive).toBe(true)
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: NONE, stillLeaving: NONE})
    expect(await syncAgreed(lab, studio, {machines: []})).toMatchObject({released: NONE, stillLeaving: NONE})
    expect([storedOf(laptop, ...every), storedOf(studio, ...every)]).toEqual([every, every])
})

it('blob-store drop is called from leaving.ts only', () => {
    const sources = path.resolve(__dirname, '../../../src')
    /** As a method, by its name in a type, or taken out of an object. */
    const using = /\.drop\b|['"]drop['"]|\{[^{}]*\bdrop\b[^{}]*\}\s*(?:=|:)/
    const users = fs.readdirSync(sources, {recursive: true, encoding: 'utf8'}).filter(name => name.endsWith('.ts'))
        .filter(name => using.test(fs.readFileSync(path.join(sources, name), 'utf8')))
    expect(users).toEqual([path.join('manager', 'holding', 'leaving.ts')])
})
