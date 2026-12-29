/** What a join that is stopped or refused says and leaves, and whether what it says to do next works. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {Ran} from "../cli/cli-lab"
import {initLibrary} from "@/manager/sample-library"
import {depsWith, refusal, runner, stoppingAt} from "../manager/library-lab"
import {edit} from "../manager/twin-lab"
import {timesAsked, withProgram} from "./audio-lab"
import {cliWith, HALFWAY, idOfUnfinished, joinCli, joinWords, leftBeside, memberNames, noFetch, oldCopy, pictureOf} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, expectSame, FILES, KICK, SyncLab} from "./sync-lab"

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

const AGAIN = /same command again/
const configOf = ({config}: LabMachine): string => fs.readFileSync(config, 'utf8')

/** Does something once, just before the first command of a kind. */
function onceBefore(isIt: (command: string, args: readonly string[]) => boolean, work: () => Promise<unknown>): CommandRunner {
    let isDone = false
    return {
        run: async (command, args, options) => {
            if (!isDone && isIt(path.basename(command), args)) {
                isDone = true
                await work()
            }
            return runner.run(command, args, options)
        },
    }
}

/** The last command that a message gives, as a shell reads it. */
function commandIn(message: string): string[] {
    const line = /run: sample-library (.*)$/m.exec(message)?.[1]
    if (line === undefined) {
        throw new Error(`There is no command at the end of a line: ${message}`)
    }
    const print = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))'
    return JSON.parse(execFileSync('/bin/sh', ['-c', `"${process.execPath}" -e '${print}' -- ${line}`], {encoding: 'utf8'}))
}

describe('what a join ends with', () => {
    it('is not 4 if the folder fails after a merge: it is no member with a config yet, and has to be run again', async () => {
        const source = await lab.machine('source')
        const laptop = lab.newcomer('laptop')
        expect((await cliWith(machines, laptop, stoppingAt('projected'), ...joinWords(laptop, source))).code).toBe(1)
        await edit(source, KICK, 'kick, louder')
        const {code, err} = await cliWith(machines, laptop, stoppingAt('committed'), ...joinWords(laptop, source))
        expect([code, fs.existsSync(laptop.config)]).toEqual([1, false])
        expect(err).toMatch(AGAIN)
        // In the message itself too, since --json has nothing else.
        expect(err).toMatch(/stop\. Once that is put right, run the same join again/)
        // Other commands cannot finish it, as they do not know the library yet.
        expect(err).not.toMatch(/undo|resolve/)
        expect((await joinCli(lab, laptop, source)).code).toBe(0)
        await expectSame({...FILES, [KICK]: 'kick, louder'}, source, laptop)
    })

    it('a folder on a disk of its own is refused before anything is asked or made', async () => {
        const laptop = lab.newcomer('laptop')
        const front = withProgram(machines, studio, 'not-asked', 'exec $real "$@"')
        const {code, err} = await lab.cli(laptop, ...joinWords({folder: '/dev'}, front))
        expect([code, err]).toEqual([1, expect.stringContaining('different disks')])
        expect(err).toContain('/dev/Samples')
        expect(err).not.toMatch(AGAIN)
        expect([timesAsked(machines, 'not-asked', 'hello'), leftBeside(laptop)]).toEqual([0, []])
    })

    it('if another library was set up meanwhile, that stays so, and it is told how to use the joined one', async () => {
        const other = await lab.machine('other')
        const laptop = lab.newcomer('laptop')
        const meddling = onceBefore(command => command === 'rsync', async () => fs.copyFileSync(other.config, laptop.config))
        const {code, err} = await cliWith(machines, laptop, {runner: meddling}, ...joinWords(laptop, studio))
        expect([code, configOf(laptop)]).toEqual([1, configOf(other)])
        for (const said of [laptop.folder, other.folder, 'SAMPLE_LIBRARY_CONFIG']) {
            expect(err).toContain(said)
        }
        expect(err).not.toMatch(AGAIN)
        expect([idOfUnfinished(laptop), leftBeside(laptop)]).toEqual([null, memberNames(laptop)])
        const second = {...laptop, config: path.join(laptop.root, 'second.json')}
        expect((await lab.cli(second, ...commandIn(err))).code).toBe(0)
        expect((await lab.cli(second, 'sync')).code).toBe(0)
        await expectSame(FILES, studio, laptop)
    })

    it('init leaves a config alone too that was written meanwhile', async () => {
        const other = await lab.machine('other')
        const laptop = lab.newcomer('laptop')
        laptop.write('a.wav', 'a')
        const meddling = onceBefore((command, args) => command === 'git' && args.includes('init'),
            async () => fs.copyFileSync(other.config, laptop.config))
        const {code, err} = await cliWith(machines, laptop, {runner: meddling}, 'init', laptop.folder, '--accept-double-space')
        expect([code, configOf(laptop)]).toEqual([1, configOf(other)])
        expect(err).toContain('SAMPLE_LIBRARY_CONFIG')
        const second = {...laptop, config: path.join(laptop.root, 'second.json')}
        expect((await lab.cli(second, ...commandIn(err))).out).toContain('Found an existing library')
    })

    it('says that it reads the older copy, and how much', async () => {
        const laptop = lab.newcomer('laptop')
        const old = oldCopy(laptop, {'a.wav': 'snare', 'b.wav': 'sub', 'long.wav': 'of no size that is needed'})
        const {err} = await joinCli(lab, laptop, studio, '--audio-from', old)
        expect(err).toMatch(/Reading 2 files \(8 bytes\) of the older copy/)
        const quiet = await joinCli(lab, lab.newcomer('quiet'), studio, '--audio-from', old, '--json')
        expect(quiet.err).toBe('')
    })
})

describe('the command for going on', () => {
    it.each(HALFWAY)('works as it is printed, with all that was asked for: %s', async (_, deps) => {
        const laptop = lab.newcomer('laptop')
        const old = path.join(laptop.root, 'outside', `Jo's "old" $copy`)
        fs.renameSync(oldCopy(laptop, {'a.wav': 'snare', 'b.wav': 'sub', 'c.wav': 'kick'}), old)
        await cliWith(machines, laptop, deps, ...joinWords(laptop, studio, '--audio-from', old))
        const {code, err} = await lab.cli(laptop, ...joinWords({folder: path.join(laptop.root, 'Elsewhere')}, studio))
        expect(code).toBe(1)
        const words = commandIn(err)
        const front = withProgram(machines, studio, `printed-${laptop.name}`, 'exec $real "$@"')
        expect(words).toEqual(expect.arrayContaining(['--name=laptop', `--audio-from=${old}`, '--accept-double-space', `--to=${laptop.folder}`]))
        const again = await lab.cli(laptop, ...words.map(word => word.replace(studio.peer.program, front.peer.program)))
        expect([again.code, timesAsked(machines, `printed-${laptop.name}`, 'rsync-out')]).toEqual([0, 0])
        expect(await (await laptop.open()).machine()).toMatchObject({name: 'laptop'})
        await expectSame(FILES, studio, laptop)
    })

    it('works for a name that looks like an option', async () => {
        const laptop = lab.newcomer('laptop')
        const words = joinWords(laptop, studio).map(word => word === 'laptop' ? '--name=-desk' : word).filter(word => word !== '--name')
        expect((await cliWith(machines, laptop, {runner: noFetch}, ...words)).code).toBe(1)
        const {err} = await lab.cli(laptop, ...joinWords({folder: path.join(laptop.root, 'Elsewhere')}, studio))
        expect((await lab.cli(laptop, ...commandIn(err))).code).toBe(0)
        expect(await (await laptop.open()).machine()).toMatchObject({name: '-desk'})
    })

    it.each(HALFWAY)('a join that goes on without --name keeps the name that it had: %s', async (_, deps) => {
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, deps, ...joinWords(laptop, studio))
        expect((await lab.cli(laptop, ...joinWords(laptop, studio).filter(word => !['--name', 'laptop'].includes(word)))).code).toBe(0)
        expect(await (await laptop.open()).machine()).toMatchObject({name: 'laptop'})
    })
})

describe('init where a join was stopped before the library was there', () => {
    const lookAt = ({root}: LabMachine): object => pictureOf(root)

    it('is refused and removes nothing, and says how to go on with the join, which works', async () => {
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, {runner: noFetch}, ...joinWords(laptop, studio))
        const id = idOfUnfinished(laptop)
        expect(id).not.toBeNull()
        fs.mkdirSync(laptop.folder, {recursive: true})
        const before = lookAt(laptop)
        const {code, err} = await lab.cli(laptop, 'init', laptop.folder, '--accept-double-space')
        expect(code).toBe(1)
        expect(err).toContain(`There is an unfinished join in ${laptop.data}.partial`)
        expect(lookAt(laptop)).toEqual(before)
        expect((await lab.cli(laptop, ...commandIn(err))).code).toBe(0)
        expect(laptop.id).toBe(id)
        await expectSame(FILES, studio, laptop)
    })

    it('is refused too if the join began while init read the folder', async () => {
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, {runner: noFetch}, ...joinWords(laptop, studio))
        const [partial, away] = [`${laptop.data}.partial`, path.join(laptop.root, 'away')]
        fs.mkdirSync(laptop.folder, {recursive: true})
        const before = pictureOf(partial)
        fs.renameSync(partial, away)
        const making = initLibrary(laptop.folder, {
            machineName: 'laptop', acceptDoubleSpace: true, onSkipped: () => fs.renameSync(away, partial),
        }, depsWith())
        expect(await refusal(making)).toMatchObject({code: 'ALREADY_EXISTS', details: [partial]})
        expect(pictureOf(partial)).toEqual(before)
        expect((await joinCli(lab, laptop, studio)).code).toBe(0)
    })
})

describe('what counts as an unfinished join', () => {
    it('is no library that init has taken over', async () => {
        const attic = lab.twin(studio, 'attic')
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, stoppingAt('projected'), ...joinWords(laptop, studio))
        expect((await lab.cli(laptop, 'init', laptop.folder)).code).toBe(0)
        expect([idOfUnfinished(laptop), leftBeside(laptop)]).toEqual([null, memberNames(laptop)])
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        fs.renameSync(laptop.config, `${laptop.config}-old`)
        expect((await joinCli(lab, laptop, attic)).err).toMatch(/is a library already/)
        expect((await lab.cli(laptop, ...joinWords({folder: path.join(laptop.root, 'New')}, studio))).code).toBe(0)
    })

    it('is no library that the config names, though its join was killed at the very end', async () => {
        const attic = lab.twin(studio, 'attic')
        const laptop = lab.newcomer('laptop')
        await cliWith(machines, laptop, stoppingAt('projected'), ...joinWords(laptop, studio))
        fs.writeFileSync(laptop.config, JSON.stringify({version: 1, folder: laptop.folder}))
        const {err} = await joinCli(lab, laptop, attic)
        expect(err).toMatch(/is a library already/)
        expect(err).not.toMatch(/unfinished/)
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        expect([idOfUnfinished(laptop), leftBeside(laptop)]).toEqual([null, memberNames(laptop)])
    })
})

describe('the note of a join that has begun', () => {
    const elsewhere = (laptop: LabMachine): Promise<Ran> =>
        lab.cli(laptop, ...joinWords({folder: path.join(laptop.root, 'Elsewhere')}, studio))

    it('stops no other command if it is damaged, and join says which file to remove', async () => {
        const other = await lab.machine('other')
        const laptop = lab.newcomer('laptop')
        for (const machine of [other, laptop]) {
            fs.writeFileSync(`${machine.config}.joining`, '{"version":1,')
        }
        // No machine is connected to sync with.
        for (const [code, ...argv] of [[0, 'status'], [4, 'sync'], [0, 'init', other.folder]] as const) {
            expect([argv, await lab.cli(other, ...argv)]).toEqual([argv, expect.objectContaining({code, err: ''})])
        }
        const {code, err} = await joinCli(lab, laptop, studio)
        expect([code, err]).toEqual([1, expect.stringMatching(/remove/i)])
        expect(err).toContain(`${laptop.config}.joining`)
        fs.rmSync(`${laptop.config}.joining`)
        expect((await joinCli(lab, laptop, studio)).code).toBe(0)
    })

    it('is not removed by another join into the same folder that is refused', async () => {
        const laptop = lab.newcomer('laptop')
        const refused: Ran[] = []
        // While the first one has not left anything yet that tells of it.
        const slow = onceBefore(command => command === 'cp', async () => refused.push(await joinCli(lab, laptop, studio)))
        const both: CommandRunner = {run: (...run) => (run[0] === 'git' ? noFetch : slow).run(...run)}
        await cliWith(machines, laptop, {runner: both}, ...joinWords(laptop, studio))
        expect(refused.map(({code}) => code)).toEqual([1])
        const {code, err} = await elsewhere(laptop)
        expect([code, err]).toEqual([1, expect.stringContaining(`${laptop.data}.partial`)])
    })

    it('is not replaced by a join into another folder that had looked before', async () => {
        const laptop = lab.newcomer('laptop')
        const second = path.join(laptop.root, 'Second')
        const meddling = onceBefore(command => command === 'ssh',
            () => cliWith(machines, laptop, {runner: noFetch}, ...joinWords(laptop, studio)))
        const {code, err} = await cliWith(machines, laptop, {runner: meddling}, ...joinWords({folder: second}, studio))
        expect([code, err]).toEqual([1, expect.stringContaining(`${laptop.data}.partial`)])
        expect(leftBeside(laptop).filter(name => name.startsWith('Second.library-data') && !name.endsWith('.lock'))).toEqual([])
        expect((await elsewhere(laptop)).err).toContain(`${laptop.data}.partial`)
    })
})
