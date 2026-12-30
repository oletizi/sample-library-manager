/** What keeps stored audio from going, whatever happens to the archive, the store or the library meanwhile. */
import fs from "node:fs"
import path from "node:path"
import {release} from "../manager/holding-lab"
import {hashOf} from "../manager/sample-folder"
import {edit} from "../manager/twin-lab"
import {overwrite, put, storedAt, withProgram} from "./audio-lab"
import {
    amountOf, damagedListOf, NONE, setArchive, storedOf, syncAgreed, typedOn, whileReading, withArchive, withoutDrums,
} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, FILES, KICK, outcomeOf, peersOf, SyncLab} from "./sync-lab"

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
const BOTH = amountOf('kick', 'snare')

/** Puts a link to the same audio, outside the store, in the place of a stored file. */
function linkOut(machine: LabMachine, text: string): string {
    const away = path.join(machine.root, 'away', hashOf(text))
    fs.mkdirSync(path.dirname(away), {recursive: true})
    fs.renameSync(storedAt(machine, text), away)
    fs.symlinkSync(away, storedAt(machine, text))
    return away
}

describe('only the word of an archive that has read its copy counts', () => {
    it('a machine that is no archive any more when it answers has confirmed nothing, whatever it was at the greeting', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        await whileReading(machines, lab, laptop, studio, typedOn(studio, 'machine', '--no-archive'))
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: NONE, stillLeaving: BOTH, notConfirmed: [KICK, 'Drums/snare.wav']})
        expect(storedOf(laptop, ...ALL)).toEqual(ALL)
    })

    it('what it said before that it has does not count: a link in its store is never confirmed, and is named each time', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        linkOut(studio, 'kick')
        const first = await syncAgreed(lab, laptop)
        expect(first).toMatchObject({released: amountOf('snare'), stillLeaving: amountOf('kick'), notConfirmed: [KICK]})
        // It is on the list of what the archive has, all the same.
        expect(fs.readFileSync(path.join(laptop.data, 'archived', studio.id), 'utf8')).toContain(hashOf('kick'))
        const {code, out} = await lab.cli(laptop, 'sync')
        expect([code, out]).toEqual([0, expect.stringMatching(/No archive has confirmed .*\(1\):\n {2}Drums\/kick\.wav/)])
        expect(out).not.toMatch(/damaged|missing/)
        expect(storedOf(laptop, 'kick')).toEqual(['kick'])
    })

    it('of several archives one is enough for each content, and what none confirms stays', async () => {
        const {studio, laptop} = await withoutDrums(lab, {...FILES, 'Drums/ride.wav': 'ride'})
        const attic = lab.twin(studio, 'attic')
        await setArchive(attic, true)
        await lab.connect(laptop, attic)
        overwrite(storedAt(studio, 'kick'), '#ick')
        overwrite(storedAt(attic, 'snare'), '#nare')
        for (const machine of [studio, attic]) {
            overwrite(storedAt(machine, 'ride'), '#ide')
        }
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: BOTH, stillLeaving: amountOf('ride'), notConfirmed: ['Drums/ride.wav']})
        expect(storedOf(laptop, ...ALL, 'ride')).toEqual(['sub', 'ride'])
    })

    it('if the connection breaks, what was confirmed before goes, the rest stays, and the trouble is told and remembered', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        await lab.connect(laptop, withProgram(machines, studio, `cut-${studio.name}`, '[ "$2" = confirm ] && [ $n -eq 2 ] && cut', 'exec $real "$@"'))
        const report = await lab.sync(laptop, {}, {limits: {transfer: {files: 1, bytes: 2 ** 30, idleS: 60}}})
        expect([report.released.files, report.stillLeaving.files, report.notConfirmed.length]).toEqual([1, 1, 1])
        expect(outcomeOf(report, studio)).toMatchObject({delivered: true, problem: expect.stringContaining('connection')})
        expect((await peersOf(laptop))[0].problem).toEqual(expect.stringContaining('connection'))
        expect(storedOf(laptop, ...ALL)).toHaveLength(2)
    })
})

describe('what is done here while the archive reads', () => {
    it('a sample that is moved into a held folder keeps its audio, and gets its file', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        await whileReading(machines, lab, laptop, studio, typedOn(laptop, 'mv', KICK, 'Bass/kick.wav'))
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('snare'), stillLeaving: NONE})
        expect([storedOf(laptop, ...ALL), laptop.snapshot()]).toEqual([['kick', 'sub'], {'Bass/kick.wav': 'kick', [SUB]: 'sub'}])
    })

    it('what is released only then waits for the next sync, and is not told as not confirmed', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        await whileReading(machines, lab, laptop, studio, typedOn(laptop, 'release', 'Bass'))
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: BOTH, stillLeaving: amountOf('sub'), notConfirmed: []})
        expect(storedOf(laptop, ...ALL)).toEqual(['sub'])
    })
})

describe('trouble with a file on this machine', () => {
    it('a stored file that cannot be removed stays and is named with the reason, the rest goes, and the sync tells all else', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        const folder = path.dirname(storedAt(laptop, 'kick'))
        fs.chmodSync(folder, 0o555)
        try {
            const {code, out} = await lab.cli(laptop, 'sync', '--json')
            expect([code, JSON.parse(out)]).toEqual([4, expect.objectContaining({
                released: amountOf('snare'), stillLeaving: amountOf('kick'), notConfirmed: [],
                notRemoved: [{path: KICK, reason: expect.stringContaining('EACCES')}],
                machines: [expect.objectContaining({address: studio.name, delivered: true, problem: null})],
            })])
            const again = await lab.cli(laptop, 'sync')
            expect([again.code, again.out]).toEqual([4, expect.stringMatching(/could not be removed .*\(1\):\n {2}Drums\/kick\.wav: .*EACCES/)])
            expect(storedOf(laptop, ...ALL)).toEqual(['kick', 'sub'])
        } finally {
            fs.chmodSync(folder, 0o755)
        }
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('kick'), notRemoved: []})
    })

    it('a file that could not leave the folder at first, and has left it by the end, is not told as kept', async () => {
        const {studio, laptop} = await withArchive(lab, {...FILES, 'Drums/Locked/ride.wav': 'ride', 'Drums/Shut/hat.wav': 'hat'})
        const [locked, shut] = ['Locked', 'Shut'].map(name => path.join(laptop.folder, 'Drums', name))
        const quoted = `'${locked.replaceAll("'", "'\\''")}'`
        await whileReading(machines, lab, laptop, studio, `chmod 755 ${quoted}`)
        fs.chmodSync(locked, 0o555)
        fs.chmodSync(shut, 0o555)
        try {
            await doOn(laptop, release('Drums'))
            const report = await syncAgreed(lab, laptop)
            expect(report).toMatchObject({released: BOTH, kept: ['Drums/Shut/hat.wav']})
            expect([laptop.has('Drums/Locked/ride.wav'), laptop.has('Drums/Shut/hat.wav')]).toEqual([false, true])
        } finally {
            fs.chmodSync(shut, 0o755)
        }
    })
})

describe('what still refers to stored audio', () => {
    it('all that machines gave to a held sample without knowing of one another stays, and the older version too', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        await edit(studio, SUB, 'sub of the studio')
        await edit(laptop, SUB, 'sub of the laptop')
        const report = await syncAgreed(lab, laptop)
        expect(report).toMatchObject({released: BOTH, stillLeaving: NONE})
        expect((await (await laptop.open()).status()).conflicts).toHaveLength(1)
        const versions = ['sub', 'sub of the studio', 'sub of the laptop']
        expect(storedOf(laptop, ...versions)).toEqual(versions)
    })

    it('the version that an unrecorded edit began from stays with its file, though its sample was moved away', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        laptop.write(SUB, 'my own work')
        await doOn(studio, {kind: 'move', from: SUB, to: 'Drums/sub.wav'})
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: BOTH, stillLeaving: NONE})
        expect([laptop.snapshot(), storedOf(laptop, ...ALL)]).toEqual([{[SUB]: 'my own work'}, ['sub']])
    })

    it('what only a history that is not merged here yet knows is not ours to judge', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        await syncAgreed(lab, laptop)
        await doOn(studio, {kind: 'add', sources: [studio.writeOutside('ride.wav', 'ride')], into: 'Drums'})
        await lab.sync(studio)
        put(laptop, ['ride'])
        const {unmerged, stillLeaving} = (await (await laptop.open()).status()).sharing
        expect([unmerged.length, stillLeaving]).toEqual([1, NONE])
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('ride')})
    })

    it('a link in the store of this machine is not the store\'s own file: it stays with what it leads to, and stops nothing', async () => {
        const {laptop} = await withoutDrums(lab, {...FILES, 'Drums/ride.wav': 'ride'})
        const away = linkOut(laptop, 'kick')
        // The same for a whole folder of the store: what is listed there looks like files of the store.
        const [folder, elsewhere] = [path.dirname(storedAt(laptop, 'snare')), path.join(laptop.root, 'elsewhere')]
        fs.renameSync(folder, elsewhere)
        fs.symlinkSync(elsewhere, folder)
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('ride'), stillLeaving: NONE, notConfirmed: []})
        expect([fs.readFileSync(away, 'utf8'), fs.readlinkSync(storedAt(laptop, 'kick'))]).toEqual(['kick', away])
        expect([storedOf(laptop, 'snare', 'ride'), fs.readlinkSync(folder)]).toEqual([['snare'], elsewhere])
    })
})

describe('a stored copy that is damaged here', () => {
    it('goes like any other if the archive has the audio, also with another size, and what was put beside it stays', async () => {
        const {laptop} = await withoutDrums(lab)
        overwrite(storedAt(laptop, 'kick'), '#ick')
        overwrite(storedAt(laptop, 'snare'), '#')
        fs.writeFileSync(`${storedAt(laptop, 'kick')}.damaged-1`, 'beside')
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: BOTH, stillLeaving: NONE})
        expect([storedOf(laptop, ...ALL), fs.existsSync(`${storedAt(laptop, 'kick')}.damaged-1`)]).toEqual([['sub'], true])
    })

    it('one that is known, and could not be replaced, goes too, and its name leaves the list of damaged audio', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        overwrite(storedAt(laptop, 'kick'), '#ick')
        expect((await lab.cli(laptop, 'check')).code).toBe(1)
        expect(fs.readFileSync(damagedListOf(laptop), 'utf8')).toBe(`${hashOf('kick')}\n`)
        await lab.connect(laptop, withProgram(machines, studio, `mute-${studio.name}`, '[ "$2" = rsync-out ] && exit 1', 'exec $real "$@"'))
        const report = await syncAgreed(lab, laptop)
        expect(report).toMatchObject({released: BOTH, stillLeaving: NONE, damagedList: null})
        expect(outcomeOf(report, studio).problem).not.toBeNull()
        expect([storedOf(laptop, ...ALL), fs.readFileSync(damagedListOf(laptop), 'utf8')]).toEqual([['sub'], ''])
        expect((await lab.cli(laptop, 'check')).code).toBe(0)
    })

    it('stays if the archive has not got it sound either', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        overwrite(storedAt(laptop, 'kick'), '#ick')
        overwrite(storedAt(studio, 'kick'), 'kic#')
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: amountOf('snare'), stillLeaving: amountOf('kick'), notConfirmed: [KICK]})
        expect(fs.readFileSync(storedAt(laptop, 'kick'), 'utf8')).toBe('#ick')
    })
})
