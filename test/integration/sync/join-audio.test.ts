/** Taking audio from an older copy when a machine joins, and the space that a join needs. */
import fs from "node:fs"
import path from "node:path"
import {FreeBytes} from "@/manager/file-cloner"
import {CommandRunner} from "@/manager/process"
import {refusal, runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {below} from "./audio-lab"
import {join, joinCli, leftBeside, memberNames, noSharing, oldCopy, pictureOf} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, expectDone, expectSame, FILES, KICK, outcomeOf, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
let studio: LabMachine
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
    studio = await lab.machine('studio')
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const GIB = 1024 ** 3

describe('--audio-from', () => {
    it('a folder that is not there, is a file or cannot be read is refused before anything is made', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'a.wav': 'snare'})
        for (const from of [path.join(old, 'missing'), path.join(old, 'a.wav')]) {
            expect(await refusal(join(machines, laptop, studio, {audioFrom: from})))
                .toMatchObject({code: 'FOLDER_UNAVAILABLE', message: expect.stringContaining('--audio-from')})
        }
        fs.chmodSync(old, 0)
        try {
            expect(await refusal(join(machines, laptop, studio, {audioFrom: old})))
                .toMatchObject({code: 'UNREADABLE_FILE', message: expect.stringContaining(old)})
        } finally {
            fs.chmodSync(old, 0o755)
        }
        expect(leftBeside(laptop)).toEqual([])
    })

    it('what cannot be read in it is told of and fetched, links are not followed, and all else is taken', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'closed.wav': 'kick', 'Shut/x.wav': 'x', 'b.wav': 'sub'})
        const outside = laptop.writeOutside('elsewhere/snare.wav', 'snare')
        fs.symlinkSync(outside, path.join(old, 'link.wav'))
        fs.symlinkSync(path.dirname(outside), path.join(old, 'Linked'))
        const before = pictureOf(old)
        const closed = [['closed.wav', 0o644], ['Shut', 0o755]] as const
        closed.forEach(([name]) => fs.chmodSync(path.join(old, name), 0))
        const {code, out} = await joinCli(lab, laptop, studio, '--audio-from', old)
        closed.forEach(([name, mode]) => fs.chmodSync(path.join(old, name), mode))
        expect(code).toBe(0)
        expect(out).toMatch(/1 file of audio.*older copy/)
        expect(out).toMatch(/cannot be read.*\(2\):\n {2}Shut\n {2}closed\.wav/i)
        expect(out).toContain('2 files of audio fetched')
        expect(pictureOf(old)).toEqual(before)
        await expectSame(FILES, studio, laptop)
    })

    it('a library is taken like any other folder: from its sample folder, and it is only read', async () => {
        const earlier = lab.twin(studio, 'earlier')
        const before = [earlier.folder, earlier.data].map(pictureOf)
        const laptop = lab.newcomer('laptop')
        const {report, taken} = await join(machines, laptop, studio, {audioFrom: earlier.folder})
        expectDone(report)
        expect([taken, outcomeOf(report, studio).audioFetched]).toEqual([{files: 3, bytes: 12, unreadable: []}, 0])
        expect([earlier.folder, earlier.data].map(pictureOf)).toEqual(before)
        await expectSame(FILES, studio, laptop)
    })

    it('a file that changes while it is taken is not stored as what it was, and its audio is fetched', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'a.wav': 'snare', 'b.wav': 'sub', 'c.wav': 'kick'})
        let changed = false
        const changing: CommandRunner = {
            run: async (command, args, options) => {
                if (path.basename(command) === 'cp' && args.includes(path.join(old, 'a.wav')) && !changed) {
                    changed = true
                    fs.writeFileSync(path.join(old, 'a.wav'), 'SNARE')
                    fs.rmSync(path.join(old, 'b.wav'))
                }
                return runner.run(command, args, options)
            },
        }
        const {report, taken} = await join(machines, laptop, studio, {audioFrom: old}, {runner: changing})
        expectDone(report)
        expect([changed, taken?.files, outcomeOf(report, studio).audioFetched]).toEqual([true, 1, 2])
        expect(laptop.isStored('SNARE')).toBe(false)
        await expectSame(FILES, studio, laptop)
        expect(await (await laptop.open()).check()).toMatchObject({ok: true})
    })
})

describe('the space that a join needs', () => {
    /** As on a disk where every copy takes its own space, with so much left for the library. */
    const leaving = (free: number): FreeBytes => {
        let probed = 2 ** 40
        return async dir => dir.endsWith('.partial') ? probed -= 64 * 1024 * 1024 : free
    }

    it('audio is not fetched if less than 1 GiB would stay free; the machine is a member, and sync goes on', async () => {
        const laptop = lab.newcomer('laptop')
        const {report} = await join(machines, laptop, studio, {}, {runner: noSharing, freeBytes: leaving(GIB + 11)})
        expect(outcomeOf(report, studio)).toMatchObject({audioFetched: 0, problem: expect.stringContaining('not enough space')})
        expect([laptop.snapshot(), below(path.join(laptop.data, 'store'))]).toEqual([{}, []])
        expectDone(await lab.sync(laptop))
        await expectSame(FILES, studio, laptop)
    })

    it('audio is not taken either; then the join is not finished, so that the old copy is used when it goes on', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'a.wav': 'snare', 'b.wav': 'sub', 'c.wav': 'kick'})
        const error = await refusal(join(machines, laptop, studio, {audioFrom: old}, {runner: noSharing, freeBytes: leaving(GIB + 11)}))
        expect(error).toMatchObject({code: 'NO_SPACE', message: expect.stringContaining('not enough space')})
        expect(below(path.join(laptop.data, 'store'))).toEqual([])
        const {report, taken} = await join(machines, laptop, studio, {audioFrom: old}, {runner: noSharing})
        expect([taken?.files, outcomeOf(report, studio).audioFetched]).toEqual([3, 0])
        await expectSame(FILES, studio, laptop)
        expect(leftBeside(laptop)).toEqual(memberNames(laptop).filter(name => name !== 'config.json'))
    })

    it('each content is taken once, however many files have it', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'a.wav': 'kick', 'b.wav': 'kick', 'c.wav': 'kick, or so'})
        const {taken} = await join(machines, laptop, studio, {audioFrom: old})
        expect(taken).toEqual({files: 1, bytes: 4, unreadable: []})
        expect(below(path.join(laptop.data, 'store')).filter(name => name.includes(hashOf('kick')))).toHaveLength(1)
        expect(laptop.read(KICK)).toBe('kick')
    })
})
