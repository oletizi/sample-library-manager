/** Joining a library with only some of its folders. The join that is killed at every step is in the join-part-killed tests. */
import fs from "node:fs"
import path from "node:path"
import {onlyHeld} from "@/manager/holding/rules"
import {BASS, storeOf} from "../manager/holding-lab"
import {refusal} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {edit} from "../manager/twin-lab"
import {cliWith, HALFWAY, idOfUnfinished, join, joinCli, joinWords, leaving, leftBeside, memberNames, noSharing, oldCopy, pictureOf} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, expectDone, FILES, headOf, KICK, outcomeOf, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
let studio: LabMachine
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
    studio = await lab.machine('studio', {...FILES, 'Flächen/Glas/Übung.wav': 'pad'})
    // An older version, which is of no use to a machine that joins.
    await edit(studio, 'Bass/sub.wav', 'sub, deeper')
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const GIB = 1024 ** 3
const SUB = 'sub, deeper'
const HELD = {'Bass/sub.wav': SUB}
const holdingOf = async (machine: LabMachine) => (await machine.open()).holding()

/** It is a member that holds only Bass, by a change of its own, and has nothing else of the audio. */
async function expectBassOnly(laptop: LabMachine): Promise<void> {
    expect([laptop.snapshot(), storeOf(laptop), await holdingOf(laptop)]).toEqual([HELD, [hashOf(SUB)], onlyHeld(['Bass'])])
    const library = await laptop.open()
    const [last, ...earlier] = await library.log()
    expect(last).toMatchObject({kind: 'hold', machine: laptop.id, summary: 'Hold only Bass (3 samples)'})
    expect(earlier.map(({id}) => id)).toEqual((await (await studio.open()).log()).map(({id}) => id))
    expect(await library.status()).toMatchObject({samples: 4, notHeld: {samples: 3, bytes: 12}, waiting: [], sharing: {missing: []}})
    expect(await library.check()).toMatchObject({ok: true, missing: []})
}

describe('join --hold', () => {
    it('join --hold brings only those folders, and counts only their space', async () => {
        const laptop = lab.newcomer('laptop')
        const having = (more: number) => ({
            runner: noSharing, freeBytes: leaving(GIB + more), limits: {transfer: {files: 1, bytes: 1024, idleS: 120}},
        })
        // 11 bytes for the store, and as many for the folder.
        const {report} = await join(machines, laptop, studio, {hold: ['Bass']}, having(21))
        expect(outcomeOf(report, studio)).toMatchObject({audioFetched: 0, problem: expect.stringContaining('needs 22 bytes')})
        expect(report.missing).toEqual([])
        const synced = await lab.sync(laptop, {}, having(22))
        expectDone(synced)
        expect(outcomeOf(synced, studio).audioFetched).toBe(1)
        await expectBassOnly(laptop)
    })

    it('says what it brought and what is not held, and the other machine knows what this one holds', async () => {
        const laptop = lab.newcomer('laptop')
        const {code, out, err} = await joinCli(lab, laptop, studio, '--hold', 'Bass')
        expect([code, err]).toEqual([0, expect.stringMatching(/Fetching from studio.*: 1 of 1 files, 11 bytes of 11 bytes/)])
        expect(out).toContain('Samples: 4')
        expect(out).toContain('Not held on this machine: 3 samples')
        expect(out).not.toMatch(/kick|snare/)
        await expectBassOnly(laptop)
        expect(leftBeside(laptop)).toEqual(memberNames(laptop))
        const journal = await studio.journal()
        expect((await journal.received()).get(laptop.id)).toBe(await headOf(laptop))
    })

    it('takes several folders, in any letters and either form of Unicode, and tells them in JSON as the library spells them', async () => {
        const laptop = lab.newcomer('laptop')
        const {code, out} = await joinCli(lab, laptop, studio, '--hold', 'bass', '--hold', 'FLÄCHEN/glas'.normalize('NFD'), '--hold=Bass', '--json')
        expect([code, JSON.parse(out)]).toEqual([0, expect.objectContaining({
            samples: 4, notHeld: {samples: 2, bytes: 9}, holding: onlyHeld(['Bass', 'Flächen/Glas']),
        })])
        expect(JSON.parse(out).report.affected).toBe(2)
        expect(laptop.snapshot()).toEqual({...HELD, 'Flächen/Glas/Übung.wav': 'pad'})
    })

    it('with --audio-from it takes only audio that belongs here, and counts only that', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'a.wav': 'kick', 'b.wav': SUB, 'c.wav': 'snare', 'd.wav': 'sub'})
        const before = pictureOf(old)
        const reading: object[] = []
        const {report, taken} = await join(machines, laptop, studio, {hold: ['Bass'], audioFrom: old, onReading: files => reading.push(files)})
        expectDone(report)
        expect([reading, taken]).toEqual([[{files: 1, bytes: 11}], {files: 1, bytes: 11, unreadable: []}])
        expect([outcomeOf(report, studio).audioFetched, pictureOf(old)]).toEqual([0, before])
        await expectBassOnly(laptop)
    })

    it.each([
        ['a folder that the library does not have', 'Drumz', 'NOT_FOUND', '"Drumz"'],
        ['a single sample', KICK, 'BAD_PATH', 'The folder around it is "Drums"'],
        ['what is no path', '../Bass', 'BAD_PATH', 'Not a library path'],
    ])('%s is refused, also beside one that is right, and nothing is left behind', async (_, folder, code, said) => {
        const laptop = lab.newcomer('laptop')
        const {code: exit, out, err} = await joinCli(lab, laptop, studio, '--hold', 'Bass', '--hold', folder, '--json')
        expect([exit, JSON.parse(out).error, err]).toEqual([1, expect.objectContaining({code, message: expect.stringContaining(said)}), ''])
        expect(leftBeside(laptop)).toEqual([])
        // In words it does not say that the same command would go on.
        expect((await joinCli(lab, laptop, studio, '--hold', folder)).err).not.toMatch(/same command again/)
        expect((await joinCli(lab, laptop, studio, '--hold', 'Bass')).code).toBe(0)
        await expectBassOnly(laptop)
    })

    it('an empty name is not understood', async () => {
        const laptop = lab.newcomer('laptop')
        const {code, err} = await joinCli(lab, laptop, studio, '--hold=')
        expect([code, err]).toEqual([2, expect.stringContaining('--hold')])
        expect(leftBeside(laptop)).toEqual([])
    })
})

describe.each(HALFWAY)('a join with --hold that was stopped %s', (_, deps, suffix) => {
    it('goes on without --hold with the same folders, and says so', async () => {
        const laptop = lab.newcomer('laptop')
        expect((await cliWith(machines, laptop, deps, ...joinWords(laptop, studio, '--hold', 'Bass'))).code).toBe(1)
        const {code, err} = await joinCli(lab, laptop, studio)
        expect([code, err]).toEqual([0, expect.stringMatching(/begun with --hold.*only these folders.*: Bass$/m)])
        await expectBassOnly(laptop)
    })

    it('goes on with the same folders in other letters, and is refused with others, naming those that it was begun with', async () => {
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, deps, ...joinWords(laptop, studio, '--hold', 'Bass'))
        const [id, before] = [idOfUnfinished(laptop), pictureOf(`${laptop.data}${suffix}`)]
        for (const others of [['Drums'], ['Bass', 'Drums']]) {
            const {code, err} = await joinCli(lab, laptop, studio, ...others.flatMap(name => ['--hold', name]))
            expect([code, err]).toEqual([1, expect.stringContaining('It was begun with --hold for "Bass"')])
            expect(err).toContain("--hold='Bass'")
        }
        expect(pictureOf(`${laptop.data}${suffix}`)).toEqual(before)
        const {code, err} = await joinCli(lab, laptop, studio, '--hold', 'BASS')
        expect([code, laptop.id]).toEqual([0, id])
        expect(err).not.toContain('begun with --hold')
        await expectBassOnly(laptop)
    })

    it('one that was begun for the whole library is refused with --hold, and goes on without', async () => {
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, deps, ...joinWords(laptop, studio))
        const {code, err} = await joinCli(lab, laptop, studio, '--hold', 'Bass')
        expect([code, err]).toEqual([1, expect.stringContaining('It was begun without --hold')])
        expect((await joinCli(lab, laptop, studio)).code).toBe(0)
        expect(laptop.snapshot()).toEqual(studio.snapshot())
        expect(await holdingOf(laptop)).toEqual([])
    })
})

it('a join that was stopped before its history came, with a folder that the library does not have, leaves nothing when it is refused', async () => {
    const laptop = lab.newcomer('laptop')
    await cliWith(machines, laptop, HALFWAY[0][1], ...joinWords(laptop, studio, '--hold', 'Drumz'))
    expect(fs.existsSync(path.join(`${laptop.data}.partial`, 'joining.json'))).toBe(true)
    expect(await refusal(join(machines, laptop, studio, {hold: ['Drumz']}))).toMatchObject({code: 'NOT_FOUND'})
    // Through the API nobody asked for the note beside the config to be taken back.
    expect(leftBeside(laptop)).toEqual([`${path.basename(laptop.config)}.joining`])
})
