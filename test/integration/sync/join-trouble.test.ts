/** Joins that are refused, stop halfway, or cannot get all audio. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SyncReport} from "@/manager/sync/types"
import {refusal, runner, stopped, stoppingAt} from "../manager/library-lab"
import {edit, journalOf} from "../manager/twin-lab"
import {timesAsked, withProgram} from "./audio-lab"
import {cliWith, idOfUnfinished, join, joinCli, joinWords, leftBeside, memberNames} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {NOT_LISTENING} from "./ssh-lab"
import {createSyncLab, expectDone, expectSame, FILES, KICK, lose, outcomeOf, peersOf, SyncLab, until} from "./sync-lab"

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

/** Stops before the history comes, when the library has not got its name yet. */
const noFetch: CommandRunner = {
    run: async (command, args, options) => {
        if (command === 'git' && args.includes('fetch')) {
            throw new Error('stop')
        }
        return runner.run(command, args, options)
    },
}

/** The two places in which a join can stop: before the library is there, and after. */
const HALFWAY = [
    ['before the library is there', {runner: noFetch}, '.partial'], ['while the folder is filled', stoppingAt('projected'), ''],
] as const

describe('a join that did not come to its end', () => {
    it.each(HALFWAY)('goes on with the same ID, but refuses another machine or library and says what is there: %s', async (_, deps, suffix) => {
        const studio = await lab.machine('studio')
        const attic = lab.twin(studio, 'attic')
        const other = await lab.machine('other', {'x.wav': 'x'})
        const laptop = lab.newcomer('laptop')
        await stopped(join(machines, laptop, studio, {}, deps))
        const id = idOfUnfinished(laptop)
        expect(id).not.toBeNull()
        expect(leftBeside(laptop).filter(name => name.endsWith('.library-data'))).toHaveLength(suffix === '' ? 1 : 0)

        for (const [through, what] of [[attic, 'another machine'], [other, 'another library']] as const) {
            const error = await refusal(join(machines, laptop, through))
            expect(error).toMatchObject({code: 'ALREADY_EXISTS', message: expect.stringContaining(what)})
            // What is there, how to go on with it, and what to remove to begin anew.
            for (const said of ['studio', `sample-library join ${studio.name} --program`, `${laptop.data}${suffix}`]) {
                expect(error.message).toContain(said)
            }
            expect(idOfUnfinished(laptop)).toBe(id)
        }
        const {report} = await join(machines, laptop, studio, {machineName: 'desk'})
        expectDone(report)
        expect(laptop.id).toBe(id)
        // The name is the one that was given last.
        expect(await (await laptop.open()).machine()).toMatchObject({name: 'desk'})
        await expectSame(FILES, studio, laptop)
        expect(leftBeside(laptop)).toEqual(memberNames(laptop).filter(name => name !== path.basename(laptop.config)))
        expect(await refusal(join(machines, laptop, studio)))
            .toMatchObject({code: 'ALREADY_EXISTS', message: expect.stringContaining('sample-library sync')})
    })

    it('is told of if another folder is given, until it is gone', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const elsewhere = path.join(laptop.root, 'Elsewhere')
        const goElsewhere = () => lab.cli(laptop, ...joinWords({folder: elsewhere}, studio))
        expect((await cliWith(machines, laptop, {runner: noFetch}, ...joinWords(laptop, studio))).code).toBe(1)
        const {code, err} = await goElsewhere()
        expect(code).toBe(1)
        expect(err).toContain(`${laptop.data}.partial`)
        expect(fs.existsSync(`${elsewhere}.library-data`)).toBe(false)
        fs.rmSync(`${laptop.data}.partial`, {recursive: true})
        expect((await goElsewhere()).code).toBe(0)
        expect(fs.readdirSync(laptop.root).filter(name => name.startsWith('config'))).toEqual(['config.json'])
    })

    it('takes the same machine at another address, and says that the same command goes on', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const cut = await cliWith(machines, laptop, stoppingAt('projected'), ...joinWords(laptop, studio))
        expect(cut.err).toMatch(/same command again/)
        const front = withProgram(machines, studio, 'front', 'exec $real "$@"')
        expect((await joinCli(lab, laptop, front)).code).toBe(0)
        expect((await peersOf(laptop)).map(({program}) => program)).toEqual([front.peer.program])
    })
})

describe('trouble in a join', () => {
    it('if some audio cannot be had, the machine is a member all the same: it says what lacks, exits with 4, and sync goes on', async () => {
        const studio = await lab.machine('studio')
        lose(studio, 'snare')
        const laptop = lab.newcomer('laptop')
        const {code, out} = await joinCli(lab, laptop, studio)
        expect(code).toBe(4)
        expect(out).toMatch(/\(1\):\n {2}Drums\/snare\.wav/)
        expect(out).toMatch(/is a member.*\n[^]*sample-library sync/)
        expect(out).toContain('Samples: 3')
        expect(laptop.snapshot()).toEqual({[KICK]: 'kick', 'Bass/sub.wav': 'sub'})
        expect(leftBeside(laptop)).toEqual(memberNames(laptop))
        fs.writeFileSync(path.join(studio.folder, 'again.wav'), 'snare')
        fs.utimesSync(path.join(studio.folder, 'again.wav'), 1, 1)
        await (await studio.open()).apply(await (await studio.open()).plan({kind: 'record'}))
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        await expectSame({...FILES, 'again.wav': 'snare'}, studio, laptop)
    })

    it('if the connection breaks once the library is there, the machine is a member, and sync goes on', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const once = path.join(machines.sshLab.home, 'cut-once')
        fs.writeFileSync(once, '')
        const front = withProgram(machines, studio, 'cutting', `if [ "$2" = rsync-out ] && [ -e '${once}' ]; then rm '${once}'; cut; fi`,
            'exec $real "$@"')
        const {code, out} = await joinCli(lab, laptop, front, '--json')
        const {report, config}: {report: SyncReport; config: string} = JSON.parse(out)
        expect([code, config]).toEqual([4, laptop.config])
        expect(outcomeOf(report, studio).problem).not.toBeNull()
        expect(laptop.snapshot()).toEqual({})
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        await expectSame(FILES, studio, laptop)
    })

    it('of two joins into one folder at once, one is refused, and the other makes the library', async () => {
        const studio = await lab.machine('studio')
        for (const [_, later] of [['at the same moment', false], ['while the other fetches audio', true]] as const) {
            const laptop = lab.newcomer('laptop')
            const [begun, go] = ['begun', 'go'].map(name => path.join(machines.sshLab.home, `${laptop.name}-${name}`))
            const front = withProgram(machines, studio, `${laptop.name}-front`, `if [ "$2" = rsync-out ]; then touch '${begun}'`,
                `    until [ -e '${go}' ]; do [ -d '${machines.sshLab.home}' ] || exit 1; sleep 0.1; done; fi`, 'exec $real "$@"')
            const outcome = async (joining: Promise<unknown>): Promise<string> => joining.then(() => 'joined', async () => (await refusal(joining)).code)
            const first = join(machines, laptop, front)
            void first.catch(() => undefined)
            if (later) {
                await Promise.race([first, until(() => fs.existsSync(begun), 'the transfer')])
                expect(await refusal((await laptop.open({ssh: machines.ssh})).sync())).toMatchObject({code: 'LOCKED'})
            }
            const second = join(machines, laptop, front)
            void second.catch(() => undefined)
            await Promise.race([first.catch(() => undefined), second.catch(() => undefined)])
            fs.writeFileSync(go, '')
            const outcomes = await Promise.all([first, second].map(outcome))
            expect(outcomes.sort()).toEqual([expect.stringMatching(/^(LOCKED|ALREADY_EXISTS)$/), 'joined'])
            await expectSame(FILES, studio, laptop)
            expect((await (await studio.journal()).received()).size).toBe(later ? 2 : 1)
        }
    })

    it('a machine that cannot be reached, has no library, or has a bad history: it says so, and no library appears', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const refused = async (through: Pick<LabMachine, 'peer'>) => {
            const {code, out} = await joinCli(lab, laptop, through, '--json')
            expect([code, fs.existsSync(laptop.config), fs.existsSync(laptop.data)]).toEqual([1, false, false])
            return JSON.parse(out).error
        }
        expect(await refused({peer: {...studio.peer, address: NOT_LISTENING}})).toMatchObject({code: 'UNREACHABLE'})
        expect(await refused(lab.newcomer('empty'))).toMatchObject({code: 'NO_LIBRARY', message: expect.stringMatching(/^On empty/)})
        // Nothing was agreed on with any of these, so nothing is left.
        expect(leftBeside(laptop)).toEqual([])
        const bad = lab.twin(studio, 'bad')
        const git = (...args: string[]) => execFileSync('git', [`--git-dir=${journalOf(bad)}`, ...args], {encoding: 'utf8'}).trim()
        git('update-ref', 'refs/heads/main',
            git('-c', 'user.name=x', '-c', 'user.email=x', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'by hand'))
        expect(await refused(bad)).toMatchObject({code: 'JOURNAL_REFUSED', message: expect.stringContaining('sample-library check')})
    })

    it('a git that is too old is told of', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        const old: CommandRunner = {
            run: async (command, args, options) => command === 'git' && args.includes('version')
                ? Buffer.from('git version 2.37.9') : runner.run(command, args, options),
        }
        expect(await refusal(join(machines, laptop, studio, {}, {runner: old})))
            .toMatchObject({code: 'TOOL_MISSING', message: expect.stringContaining('2.38')})
        expect(fs.existsSync(laptop.data)).toBe(false)
    })

    it('what came from the other machine since is there too, and each content is fetched once', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.newcomer('laptop')
        await stopped(join(machines, laptop, studio, {}, stoppingAt('projected')))
        await edit(studio, KICK, 'kick, louder')
        const front = withProgram(machines, studio, 'counting', 'exec $real "$@"')
        const {report} = await join(machines, laptop, front)
        expectDone(report)
        expect([outcomeOf(report, studio).audioFetched, timesAsked(machines, 'counting', 'rsync-out')]).toEqual([1, 1])
        await expectSame({...FILES, [KICK]: 'kick, louder'}, studio, laptop)
    })

    it('what is not understood is bad usage, and makes nothing', async () => {
        const laptop = lab.newcomer('laptop')
        const to = ['--to', laptop.folder]
        for (const argv of [['join'], ['join', 'x'], ['join', 'x', 'y', ...to], ['join', '', ...to], ['join', 'x', '--to', ''], ['join', 'x', ...to, '--dry-run'],
            ['join', 'x', ...to, '--audio-from', ''], ['join', 'x', ...to, '--all-versions'], ['sync', '--audio-from', 'x']]) {
            expect([argv, (await lab.cli(laptop, ...argv)).code]).toEqual([argv, 2])
        }
        expect((await lab.cli(laptop, 'join', 'x', ...to, '--name', ' ')).err).toContain('--name')
        expect((await lab.cli(laptop, 'join', '--help')).out).toMatch(/join <address> --to <folder>[^]*--audio-from/)
        expect(leftBeside(laptop)).toEqual([])
    })
})
