/** Joining a library over SSH. Trouble on the way is in join-trouble.test.ts, and the sweep over all steps in the join-killed tests. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {refusal, stoppingAt, takingSpace} from "../manager/library-lab"
import {edit, journalOf, machineOf} from "../manager/twin-lab"
import {cliWith, join, joinCli, joinWords, leftBeside, memberNames, noSharing, oldCopy, ownOf, pictureOf} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {add, createSyncLab, doOn, expectDone, expectSame, FILES, headOf, KICK, outcomeOf, peersOf, refsOf, SyncLab} from "./sync-lab"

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

const NOW = {[KICK]: 'kick, louder', 'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub'}

/** A machine with a library that has a past. */
async function studioWithPast(): Promise<LabMachine> {
    const studio = await lab.machine('studio')
    await edit(studio, KICK, 'kick, louder')
    await add(studio, 'Hats/open.wav', 'open')
    await doOn(studio, {kind: 'delete', path: 'Hats/open.wav'})
    await doOn(studio, {kind: 'move', from: 'Bass', to: 'Low'})
    return studio
}

const changesOf = async (machine: LabMachine) => (await machine.open()).log()

describe('join', () => {
    it('a joined machine has the library, the whole history and an ID of its own, and the folder is right', async () => {
        const studio = await studioWithPast()
        const laptop = lab.newcomer('laptop')
        const {code, out, err} = await joinCli(lab, laptop, studio)
        expect([code, err]).toEqual([0, expect.stringMatching(/Fetching from studio: 3 of 3 files/)])
        expect(out).toContain(laptop.folder)
        expect(out).toContain('Samples: 3')
        await expectSame(NOW, studio, laptop)
        expect(await changesOf(laptop)).toEqual(await changesOf(studio))
        expect(laptop.id).not.toBe(studio.id)
        const library = await laptop.open()
        expect(await library.machine()).toEqual({id: laptop.id, name: 'laptop', archive: false})
        expect(await peersOf(laptop)).toMatchObject([{address: studio.name, machine: {id: studio.id}, problem: null, lastSync: expect.any(String)}])
        // An ordinary machine has the audio of the samples as they are now.
        expect(['kick, louder', 'kick', 'open'].map(laptop.isStored)).toEqual([true, false, false])
        expect(await library.check()).toMatchObject({ok: true})
        expect(leftBeside(laptop)).toEqual(memberNames(laptop))

        // From here on it is a machine like any other.
        await add(laptop, 'Hats/closed.wav', 'closed')
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        await lab.connect(studio, laptop)
        expectDone(await lab.sync(studio))
        await expectSame({...NOW, 'Hats/closed.wav': 'closed'}, studio, laptop)
    })

    it('the machine joined through is changed in nothing', async () => {
        const studio = await studioWithPast()
        await lab.connect(studio, lab.twin(studio, 'attic'))
        const [before, head] = [ownOf(studio), await headOf(studio)]
        const laptop = lab.newcomer('laptop')
        const {report} = await join(machines, laptop, studio, {audioFrom: oldCopy(laptop, {'x.wav': 'sub', 'y.wav': 'only here'})})
        expectDone(report)
        expect(ownOf(studio)).toEqual(before)
        // It has been told what the new machine has, which is nothing new, and records of nobody else.
        expect(refsOf(studio).trim().split('\n')).toEqual([`refs/heads/main ${head}`, `refs/machines/${laptop.id} ${head}`])
        expect(await headOf(laptop)).toBe(head)
    })

    it('--audio-from takes what it can from an old folder, which stays untouched, and fetches only the rest', async () => {
        const studio = await studioWithPast()
        const laptop = lab.newcomer('laptop')
        // Under other names, and one of them with the name and size of a sample, but other audio.
        const old = oldCopy(laptop, {'Old/a.wav': 'snare', 'b.wav': 'sub', [KICK]: 'kick, LOUDER', 'mine.wav': 'only here', 'kick v1.wav': 'kick'})
        fs.chmodSync(path.join(old, 'b.wav'), 0o444)
        const before = pictureOf(old)
        const {code, out} = await joinCli(lab, laptop, studio, '--audio-from', old)
        expect(code).toBe(0)
        expect(out).toMatch(/2 files of audio.*older copy/)
        expect(out).toContain('1 file of audio fetched')
        expect(pictureOf(old)).toEqual(before)
        await expectSame(NOW, studio, laptop)
        expect(['only here', 'kick, LOUDER'].map(laptop.isStored)).toEqual([false, false])
        expect(await (await laptop.open()).check()).toMatchObject({ok: true})
        // Neither the library nor its folder shares a file with the old copy: an edit there reaches nothing here.
        fs.writeFileSync(path.join(old, 'Old/a.wav'), 'SNARE')
        await expectSame(NOW, laptop)
    })

    it('refuses a folder that is not empty or is a library, and one inside or around --audio-from', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'Old/a.wav': 'snare'})
        const before = pictureOf(path.dirname(old))
        const refused = async (to: string, ...more: readonly string[]) => {
            const {code, out} = await lab.cli(laptop, ...joinWords({folder: to}, studio, ...more), '--json')
            expect(code).toBe(1)
            return JSON.parse(out).error
        }
        expect(await refused(old)).toMatchObject({code: 'ALREADY_EXISTS', message: expect.stringMatching(/not empty.*--audio-from/)})
        expect(await refused(path.join(old, 'Old/a.wav'))).toMatchObject({code: 'ALREADY_EXISTS'})
        expect(await refused(path.join(laptop.root, 'no', 'such'))).toMatchObject({code: 'NOT_FOUND'})
        for (const to of [path.join(old, 'New'), path.join(old, 'Old', 'New')]) {
            expect(await refused(to, '--audio-from', old)).toMatchObject({code: 'BAD_PATH', message: expect.stringContaining('--audio-from')})
        }
        expect([pictureOf(path.dirname(old)), leftBeside(laptop)]).toEqual([before, []])
        // Around it, the folder is not empty either, but this says more.
        expect(await refused(path.dirname(old), '--audio-from', old)).toMatchObject({code: 'BAD_PATH'})
        fs.mkdirSync(laptop.folder)
        expect(await refused(laptop.folder, '--audio-from', laptop.folder)).toMatchObject({code: 'BAD_PATH'})

        const library = await lab.machine('library', {})
        const [own, files] = [ownOf(library), leftBeside(library)]
        expect(await refused(library.folder)).toMatchObject({code: 'ALREADY_EXISTS', message: expect.stringMatching(/is a library already/)})
        expect([ownOf(library), leftBeside(library)]).toEqual([own, files])
        expect(fs.existsSync(laptop.config)).toBe(false)
        // An empty folder is as good as none, also if the Finder has been there.
        fs.writeFileSync(path.join(laptop.folder, '.DS_Store'), 'finder')
        expect((await joinCli(lab, laptop, studio)).code).toBe(0)
        fs.rmSync(path.join(laptop.folder, '.DS_Store'))
        await expectSame(FILES, studio, laptop)
    })

    it('asks for --accept-double-space where copies cannot share blocks', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const deps = {runner: noSharing, freeBytes: takingSpace()}
        const error = await refusal(join(machines, laptop, studio, {acceptDoubleSpace: false}, deps))
        expect(error).toMatchObject({code: 'NO_BLOCK_SHARING', message: expect.stringContaining('twice')})
        expect([laptop.folder, laptop.data, `${laptop.data}.partial`].filter(fs.existsSync)).toEqual([])
        const {code, err} = await cliWith(machines, laptop, deps, ...joinWords(laptop, studio).filter(word => word !== '--accept-double-space'))
        expect([code, err]).toEqual([1, expect.stringContaining('add --accept-double-space')])
        expect(fs.existsSync(laptop.config)).toBe(false)
        const {library} = await join(machines, laptop, studio, {}, deps)
        await expectSame(FILES, studio, laptop)
        expect(await library.status()).toMatchObject({pending: false})
        const machine: unknown = JSON.parse(fs.readFileSync(path.join(laptop.data, 'machine.json'), 'utf8'))
        expect(machine).toMatchObject({sharesBlocks: false})
    })

    it('a wiped machine that joins again gets a new ID, and the others sync with it', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        expect((await joinCli(lab, laptop, studio)).code).toBe(0)
        const first = laptop.id
        await lab.connect(studio, laptop)
        await add(laptop, 'Hats/closed.wav', 'closed')
        expectDone(await lab.sync(laptop))
        expectDone(await lab.sync(studio))

        for (const file of [laptop.folder, laptop.data, laptop.config]) {
            fs.rmSync(file, {recursive: true})
        }
        expect((await joinCli(lab, laptop, studio)).code).toBe(0)
        expect(laptop.id).not.toBe(first)
        await edit(studio, KICK, 'kick, louder')
        await add(laptop, 'Hats/open.wav', 'open')
        const report = await lab.sync(studio)
        expectDone(report)
        expect(outcomeOf(report, laptop).note).toMatch(/new ID/)
        expect((await peersOf(studio)).map(({machine}) => machine.id)).toEqual([laptop.id])
        expectDone(await lab.sync(laptop))
        await expectSame({...FILES, [KICK]: 'kick, louder', 'Hats/closed.wav': 'closed', 'Hats/open.wav': 'open'}, studio, laptop)
    })

    it('a machine whose own history the others refuse can join into a new folder, and import takes along what they lack', async () => {
        const {studio, laptop} = await lab.pair()
        const git = (...args: string[]) => execFileSync('git', [`--git-dir=${journalOf(laptop)}`, ...args], {encoding: 'utf8'}).trim()
        git('update-ref', 'refs/heads/main',
            git('-c', 'user.name=x', '-c', 'user.email=x', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'by hand'))
        laptop.write('Hats/closed.wav', 'closed')
        const {problem} = outcomeOf(await lab.sync(studio), laptop)
        expect(problem).not.toBeNull()

        // The config names the library that is refused, so the owner is told what to do about that.
        const old = {folder: pictureOf(laptop.folder), id: machineOf(laptop)}
        const again = {...laptop, folder: path.join(laptop.root, 'New'), data: path.join(laptop.root, 'New.library-data')}
        const refused = await joinCli(lab, again, studio)
        expect(refused.code).toBe(1)
        expect(refused.err).toContain(laptop.config)
        fs.renameSync(laptop.config, `${laptop.config}-old`)
        const {code, out} = await joinCli(lab, again, studio, '--audio-from', laptop.folder)
        expect([code, out]).toEqual([0, expect.stringMatching(/3 files of audio.*older copy/)])
        expect(pictureOf(laptop.folder)).toEqual(old.folder)
        expect(machineOf(again)).not.toBe(old.id)

        const taken = await lab.cli(again, 'import', laptop.folder)
        expect([taken.code, taken.out]).toEqual([0, expect.stringMatching(/New to the library, to be added \(1\):\s+Hats\/closed\.wav/)])

        await edit(studio, KICK, 'kick, louder')
        const report = await lab.sync(studio)
        expectDone(report)
        expect(outcomeOf(report, laptop).note).toMatch(/new ID/)
        expect((await lab.cli(again, 'sync')).code).toBe(0)
        expect(fs.readFileSync(path.join(again.folder, KICK), 'utf8')).toBe('kick, louder')
        expect(studio.read('Hats/closed.wav')).toBe('closed')
    })

    it('writes the config last, and refuses if another library is configured', async () => {
        const studio = await lab.machine('studio')
        const other = await lab.machine('other')
        const laptop = lab.newcomer('laptop')
        const theirs = fs.readFileSync(other.config, 'utf8')
        fs.writeFileSync(laptop.config, theirs)
        const {code, err} = await joinCli(lab, laptop, studio)
        expect([code, err]).toEqual([1, expect.stringContaining(other.folder)])
        expect(err).toContain('SAMPLE_LIBRARY_CONFIG')
        expect([leftBeside(laptop), fs.readFileSync(laptop.config, 'utf8')]).toEqual([[path.basename(laptop.config)], theirs])
        fs.rmSync(laptop.config)

        const seen: boolean[] = []
        const {library} = await join(machines, laptop, studio, {
            onProgress: () => seen.push(fs.existsSync(laptop.config)),
            remember: async folder => {
                expect([folder, laptop.snapshot()]).toEqual([laptop.folder, FILES])
                seen.push(true)
            },
        })
        expect(seen).toEqual([false, true])
        // It does so by itself only on the command line.
        expect([library.folder, fs.existsSync(laptop.config)]).toEqual([laptop.folder, false])

        // There it comes after everything else, so a join that stops before its end leaves none.
        const desk = lab.newcomer('desk')
        const cut = await cliWith(machines, desk, stoppingAt('projected'), ...joinWords(desk, studio))
        expect([cut.code, fs.existsSync(desk.config), desk.snapshot()]).toEqual([1, false, FILES])
        expect((await joinCli(lab, desk, studio)).code).toBe(0)
        expect(JSON.parse(fs.readFileSync(desk.config, 'utf8'))).toEqual({version: 1, folder: desk.folder})
        expect(leftBeside(desk)).toEqual(memberNames(desk))
        await expectSame(FILES, studio, desk)
    })
})
