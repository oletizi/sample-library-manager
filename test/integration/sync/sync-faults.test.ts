/** Trouble during a sync. The sweeps over all its steps are in the sync-killed and sync-cut tests. */
import {execFileSync} from "node:child_process"
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {withLock} from "@/manager/lock"
import {SyncReport} from "@/manager/sync/types"
import {refusal} from "../manager/library-lab"
import {edit, journalOf, machineOf} from "../manager/twin-lab"
import {hashOf} from "../manager/sample-folder"
import {withProgram} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {
    add, ALL_DONE, createSyncLab, doOn, expectDone, expectSame, FILES, headOf, KICK, lose, outcomeOf, peersOf, refsOf, SyncLab, until,
} from "./sync-lab"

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

const statusOf = async (machine: LabMachine) => (await machine.open()).status()

/** Knows the machine by a program in front of its own; see `withProgram`. */
async function connectThrough(from: LabMachine, to: LabMachine, ...lines: readonly string[]): Promise<void> {
    await lab.connect(from, withProgram(machines, to, `front-${from.name}-${to.name}`, ...lines))
}

/** A sync that has begun to send audio, and goes on when it is told to. */
async function syncingHalfway(from: LabMachine, to: LabMachine): Promise<{going: Promise<SyncReport>; goOn: () => void}> {
    const [begun, go] = ['begun', 'go'].map(name => path.join(machines.sshLab.home, `${from.name}-${name}`))
    // If the test fails before it says so, this ends when the lab is removed, and does not wait for ever.
    await connectThrough(from, to, `if [ "$2" = rsync-in ]; then touch '${begun}'`,
        `    until [ -e '${go}' ]; do [ -d '${machines.sshLab.home}' ] || exit 1; sleep 0.1; done; fi`, 'exec $real "$@"')
    const going = lab.sync(from)
    // If it ends before that, its own error says more than the time that was waited.
    await Promise.race([going, until(() => fs.existsSync(begun), 'the transfer')])
    return {going, goOn: () => fs.writeFileSync(go, '')}
}

describe('trouble in a sync', () => {
    it('an archive restored from an older backup: gets history and audio, says to run sync there, and is right after that', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await lab.connect(laptop, studio)
        await (await studio.open()).setArchive(true)
        const backup = path.join(studio.root, 'backup')
        for (const from of [studio.folder, studio.data]) {
            fs.cpSync(from, path.join(backup, path.basename(from)), {recursive: true, preserveTimestamps: true})
        }
        await add(studio, 'Hats/open.wav', 'open')
        await edit(laptop, KICK, 'kick, louder')
        expectDone(await lab.sync(laptop))
        await lab.sync(studio)
        expectDone(await lab.sync(laptop))

        for (const to of [studio.folder, studio.data]) {
            fs.rmSync(to, {recursive: true})
            fs.cpSync(path.join(backup, path.basename(to)), to, {recursive: true, preserveTimestamps: true})
        }
        expect(studio.isStored('open')).toBe(false)
        const outcome = outcomeOf(await lab.sync(laptop), studio)
        expect(outcome).toMatchObject({reached: true, received: false, delivered: true, applied: false, audioSent: 2, audioUnconfirmed: 0})
        expect(outcome.problem).toMatch(/backup.*sample-library sync/)
        expect([studio.isStored('open'), studio.isStored('kick, louder')]).toEqual([true, true])

        await lab.sync(studio)
        expectDone(await lab.sync(laptop))
        await expectSame({...FILES, [KICK]: 'kick, louder', 'Hats/open.wav': 'open'}, studio, laptop)
        expect(await (await studio.open()).check()).toMatchObject({ok: true})
    })

    it('a machine set up again under a new ID at the same address is taken for the new machine, and that is told', async () => {
        const {studio, laptop} = await lab.pair()
        expectDone(await lab.sync(laptop))
        const old = studio.id
        const again = lab.twin(studio, 'again')
        // The same address and program lead to the new one.
        fs.copyFileSync(again.config, studio.config)
        await add(laptop, 'Hats/closed.wav', 'closed')
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(outcomeOf(report, studio).note).toMatch(/new|another/)
        expect((await peersOf(laptop)).map(({machine, address}) => [machine.id, address])).toEqual([[machineOf(again), studio.name]])
        expect(machineOf(again)).not.toBe(old)
        expect(again.isStored('closed')).toBe(true)
        expect(outcomeOf(await lab.sync(laptop), studio).note).toBeNull()
    })

    it('a machine with another library is refused, and nothing is changed on either side', async () => {
        const {studio, laptop} = await lab.pair()
        const other = await lab.machine('other', {'x.wav': 'x'})
        await add(laptop, 'Hats/closed.wav', 'closed')
        const before = [refsOf(laptop), refsOf(other), laptop.snapshot(), other.snapshot()]
        const now = () => [refsOf(laptop), refsOf(other), laptop.snapshot(), other.snapshot()]
        expect(await refusal(lab.connect(laptop, other))).toMatchObject({code: 'JOURNAL_REFUSED', message: expect.stringContaining('library')})
        expect((await peersOf(laptop)).map(({machine}) => machine.id)).toEqual([studio.id])
        // It was the right one when it was connected.
        fs.copyFileSync(other.config, studio.config)
        const outcome = outcomeOf(await lab.sync(laptop), studio)
        expect(outcome).toMatchObject({received: false, delivered: false, audioSent: 0, problem: expect.stringContaining('library')})
        expect([now(), other.isStored('closed')]).toEqual([before, false])
        expect((await peersOf(laptop)).map(({machine}) => machine.id)).toEqual([studio.id])
    })

    it('a machine that is lost before it can say what audio it has is not said to have none', async () => {
        const {studio, laptop} = await lab.pair()
        const away = await lab.sync(laptop)
        expectDone(away)
        lose(laptop, 'kick')
        await connectThrough(laptop, studio, 'if [ "$2" = lacking ]; then exit 255; fi', 'exec $real "$@"')
        const report = await lab.sync(laptop)
        expect(outcomeOf(report, studio)).toMatchObject({reached: true, problem: expect.any(String)})
        expect(report).toMatchObject({missing: [], missingOldVersions: []})
    })

    it('takes in what a killed sync has left on the other machine, also if there is nothing more to send', async () => {
        const {studio, laptop} = await lab.pair()
        expectDone(await lab.sync(laptop))
        const delivered = path.join(studio.data, 'incoming', 'delivered')
        for (const folder of [laptop.id, `${laptop.id}.adopting-${randomUUID()}`]) {
            const hash = hashOf('kick')
            fs.mkdirSync(path.join(delivered, folder, hash.slice(0, 2)), {recursive: true})
            fs.writeFileSync(path.join(delivered, folder, hash.slice(0, 2), hash), 'kick')
        }
        expectDone(await lab.sync(laptop))
        expect(fs.readdirSync(delivered)).toEqual([])
    })

    it('sends audio before the history that names it, to an archive and to any other machine', async () => {
        for (const archive of [false, true]) {
            const studio = await lab.machine('studio')
            const laptop = lab.twin(studio, 'laptop')
            await (await studio.open()).setArchive(archive)
            const asked = path.join(machines.sshLab.home, `${laptop.name}-asked`)
            await connectThrough(laptop, studio, `echo "$2" >> '${asked}'`, 'exec $real "$@"')
            await add(laptop, 'Hats/closed.wav', 'closed')
            expectDone(await lab.sync(laptop))
            const verbs = fs.readFileSync(asked, 'utf8').trim().split('\n')
            expect(verbs.filter(verb => ['rsync-in', 'accept'].includes(verb))).toEqual(['rsync-in', 'accept'])
            expect(verbs.lastIndexOf('adopt')).toBeLessThan(verbs.indexOf('accept'))
        }
    })

    it('two machines that sync with each other at the same moment both succeed', async () => {
        const {studio, laptop} = await lab.pair()
        const files: Record<string, string> = {...FILES}
        for (let round = 0; round < 3; round++) {
            for (const machine of [studio, laptop]) {
                const [name, content] = [`Round/${machine.name} ${round}.wav`, `${machine.name} ${round}`]
                await add(machine, name, content)
                files[name] = content
            }
            const reports = await Promise.all([lab.sync(studio), lab.sync(laptop)])
            expect(reports.flatMap(report => report.machines)).toMatchObject([ALL_DONE, ALL_DONE].map(({problem}) => ({problem})))
        }
        await lab.sync(studio)
        await lab.sync(laptop)
        await lab.sync(studio)
        await expectSame(files, studio, laptop)
    })

    it('add and mv work while audio is moving, and what they record is sent or shown as unsent', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await edit(laptop, KICK, 'kick, louder')
        const {going, goOn} = await syncingHalfway(laptop, studio)
        await add(laptop, 'Hats/closed.wav', 'closed')
        const last = await doOn(laptop, {kind: 'move', from: 'Bass', to: 'Low'})
        goOn()
        expectDone(await going)
        const {unsent} = (await statusOf(laptop)).sharing
        const received = (await (await studio.journal()).received()).get(laptop.id)
        expect(unsent).toBe(received === last ? 0 : 2)
        expect([await headOf(laptop), laptop.snapshot()])
            .toEqual([last, {[KICK]: 'kick, louder', 'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub', 'Hats/closed.wav': 'closed'}])
        expectDone(await lab.sync(laptop))
        expect((await statusOf(laptop)).sharing.unsent).toBe(0)
        await lab.sync(studio)
        await expectSame(laptop.snapshot(), studio, laptop)
    })

    it('a second sync on this machine is LOCKED and names the first', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await edit(laptop, KICK, 'kick, louder')
        const {going, goOn} = await syncingHalfway(laptop, studio)
        const error = await refusal(lab.sync(laptop))
        goOn()
        expect(error.code).toBe('LOCKED')
        expect(error.message).toMatch(new RegExp(`syncing.*process ${process.pid}`))
        expectDone(await going)
    })

    it('connect, disconnect and machine --archive are LOCKED during a sync, change nothing, and work after it', async () => {
        const studio = await lab.machine('studio')
        const [laptop, attic] = [lab.twin(studio, 'laptop'), lab.twin(studio, 'attic')]
        await edit(laptop, KICK, 'kick, louder')
        const {going, goOn} = await syncingHalfway(laptop, studio)
        const known = await peersOf(laptop)
        const commands = [['connect', attic.name, '--program', attic.peer.program], ['disconnect', studio.name], ['machine', '--archive']]
        for (const words of commands) {
            const {code, out} = await lab.cli(laptop, ...words, '--json')
            expect([words[0], code, JSON.parse(out).error.code]).toEqual([words[0], 1, 'LOCKED'])
        }
        expect([await peersOf(laptop), (await (await laptop.open()).machine()).archive]).toEqual([known, false])
        goOn()
        expectDone(await going)
        for (const words of commands) {
            expect(await lab.cli(laptop, ...words)).toMatchObject({code: 0, err: ''})
        }
        expect((await peersOf(laptop)).map(({machine}) => machine.id)).toEqual([attic.id])
        expect((await (await laptop.open()).machine()).archive).toBe(true)
    })

    it('a machine whose history is refused is told of with its reason, and the others are synced', async () => {
        const studio = await lab.machine('studio')
        const [bad, laptop, attic] = ['bad', 'laptop', 'attic'].map(name => lab.twin(studio, name))
        await lab.connect(laptop, bad, attic)
        const git = (...args: string[]) => execFileSync('git', [`--git-dir=${journalOf(bad)}`, ...args], {encoding: 'utf8'}).trim()
        const change = git('-c', 'user.name=x', '-c', 'user.email=x', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'by hand')
        git('update-ref', 'refs/heads/main', change)
        await edit(attic, KICK, 'kick, louder')
        await add(laptop, 'Hats/closed.wav', 'closed')
        const report = await lab.sync(laptop)
        expect(outcomeOf(report, bad)).toMatchObject({reached: true, received: false, problem: expect.stringContaining(change)})
        expect(outcomeOf(report, attic)).toMatchObject(ALL_DONE)
        expect(laptop.read(KICK)).toBe('kick, louder')
        await lab.sync(attic)
        await expectSame({...FILES, [KICK]: 'kick, louder', 'Hats/closed.wav': 'closed'}, laptop, attic)
        expect((await peersOf(laptop)).map(({problem}) => problem === null)).toEqual([false, true])
    })

    it('exits with 4 when a machine that was reached refuses our history, has another protocol, or does not confirm audio; the others are synced', async () => {
        const studio = await lab.machine('studio')
        const refusal = JSON.stringify({error: {code: 'JOURNAL_REFUSED', message: 'The history is odd', details: []}})
        const cases = {
            refuses: ['if [ "$2" = accept ]; then', `cat <<'END'`, refusal, 'END', 'exit 1; fi'],
            older: [`if [ "$2" = hello ] && [ $n -gt 1 ]; then $real "$@" | sed 's/"protocol":2/"protocol":1/'; exit; fi`],
            unsure: [`if [ "$2" = adopt ]; then echo "{\\"asked\\":$(($(wc -l))),\\"held\\":[],\\"refused\\":[]}"; exit; fi`],
        }
        for (const [name, lines] of Object.entries(cases)) {
            const [laptop, odd, attic] = ['laptop', name, 'attic'].map(each => lab.twin(studio, each))
            await connectThrough(laptop, odd, ...lines, 'exec $real "$@"')
            await lab.connect(laptop, attic)
            await add(laptop, 'Hats/closed.wav', 'closed')
            const {code, out} = await lab.cli(laptop, 'sync', '--json')
            const report: SyncReport = JSON.parse(out)
            expect([name, code]).toEqual([name, 4])
            const {problem, delivered, audioUnconfirmed} = outcomeOf(report, odd)
            expect([problem !== null, delivered, audioUnconfirmed]).toEqual([true, name === 'unsure', name === 'unsure' ? 1 : 0])
            expect(problem).toMatch({refuses: /odd.*sample-library join <address> --to <new folder>.*sample-library import <old folder>.*skips files with names/s, older: /Update sample-library on/, unsure: /check/}[name] ?? /never/)
            expect(outcomeOf(report, attic)).toMatchObject(ALL_DONE)
            expect(attic.isStored('closed')).toBe(true)
        }
    })

    it('what is not confirmed is shown as not archived', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await (await studio.open()).setArchive(true)
        const silent = path.join(machines.sshLab.home, 'confirms-nothing')
        await connectThrough(laptop, studio,
            `if [ "$2" = adopt ] && [ -e '${silent}' ]; then echo "{\\"asked\\":$(($(wc -l))),\\"held\\":[],\\"refused\\":[]}"; exit; fi`,
            'exec $real "$@"')
        await add(laptop, 'Hats/closed.wav', 'closed')
        fs.writeFileSync(silent, '')
        expect(outcomeOf(await lab.sync(laptop), studio)).toMatchObject({audioSent: 0, audioUnconfirmed: 1, problem: expect.any(String)})
        expect((await statusOf(laptop)).sharing).toMatchObject({notArchived: ['Hats/closed.wav'], unsent: 0})
        fs.rmSync(silent)
        expectDone(await lab.sync(laptop))
        expect((await statusOf(laptop)).sharing.notArchived).toEqual([])
    })
})

describe('trouble of other kinds', () => {
    it('a stored copy that is damaged here is told as that, and history goes on', async () => {
        const {studio, laptop} = await lab.pair()
        await add(laptop, 'Hats/closed.wav', 'closed')
        const file = path.join(laptop.data, 'store', fs.readdirSync(path.join(laptop.data, 'store')).flatMap(dir =>
            fs.readdirSync(path.join(laptop.data, 'store', dir)).map(name => path.join(dir, name)))
            .find(name => fs.readFileSync(path.join(laptop.data, 'store', name), 'utf8') === 'closed') ?? 'nowhere')
        fs.chmodSync(file, 0o644)
        fs.writeFileSync(file, 'clOsed')
        const outcome = outcomeOf(await lab.sync(laptop), studio)
        expect(outcome).toMatchObject({audioSent: 0, audioUnconfirmed: 1, delivered: true})
        expect(outcome.problem).toMatch(/this machine.*sample-library check/)

        // It knows of that now, and does not offer the audio any more.
        expect(await lab.sync(studio)).toMatchObject({missing: ['Hats/closed.wav'], machines: [{problem: null}]})

        // And the other way round, when it has not noticed.
        fs.rmSync(path.join(laptop.data, 'damaged-audio'))
        const report = await lab.sync(studio)
        expect(outcomeOf(report, laptop).problem).toMatch(/there.*sample-library check/)
        // It says that it has it, so it is not one that nobody has.
        expect(report.missing).toEqual([])
        expect((await statusOf(studio)).sharing.missing).toEqual(['Hats/closed.wav'])
    })

    it('a git that hangs there is ended when its time is over, with the ssh that it started, and the others are synced', async () => {
        const studio = await lab.machine('studio')
        const [laptop, attic] = [lab.twin(studio, 'laptop'), lab.twin(studio, 'attic')]
        // Git gets the command that connects as one line for the shell.
        const hanging = path.join(machines.sshLab.home, 'hanging-ssh')
        const pids = `${hanging}-pids`
        fs.writeFileSync(hanging, ['#!/bin/sh', 'case "$*" in', `  *${studio.name}*git-*|*${studio.name}*upload-pack*|*${studio.name}*receive-pack*)`,
            `    echo $$ >> '${pids}'; exec sleep 60;;`, 'esac', 'exec "$@"', ''].join('\n'), {mode: 0o755})
        await lab.connect(laptop, studio, attic)
        await edit(studio, KICK, 'kick, louder')
        await add(laptop, 'Hats/closed.wav', 'closed')
        const begun = Date.now()
        const report = await lab.sync(laptop, {}, {ssh: [hanging, ...machines.ssh], limits: {gitMs: 3000}})
        expect(Date.now() - begun).toBeLessThan(50_000)
        expect(outcomeOf(report, studio)).toMatchObject({received: false, problem: expect.stringMatching(/3 s/)})
        expect(outcomeOf(report, attic)).toMatchObject(ALL_DONE)
        const started = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number)
        expect(started.length).toBeGreaterThan(0)
        await until(() => started.every(pid => {
            try {
                process.kill(pid, 0)
                return false
            } catch {
                return true
            }
        }), 'the end of every ssh')
    })

    it('trouble with our own disk ends the sync with an error, and the next one goes on', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        const incoming = path.join(laptop.data, 'incoming')
        fs.rmSync(incoming, {recursive: true, force: true})
        fs.writeFileSync(incoming, 'in the way')
        await expect(lab.sync(laptop)).rejects.toThrow(incoming)
        fs.rmSync(incoming)
        expectDone(await lab.sync(laptop))
        await expectSame({...FILES, [KICK]: 'kick, louder'}, laptop, studio)
    })

    it('waits for another command to be done with the library, but not for ever', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        const lock = path.join(laptop.data, 'lock')
        let going: Promise<SyncReport> | null = null
        await withLock(lock, 'a long change', async () => {
            const error = await refusal(lab.sync(laptop, {}, {limits: {lockMs: 300}}))
            expect([error.code, error.message]).toEqual(['LOCKED', expect.stringContaining('a long change')])
            let isDone = false
            going = lab.sync(laptop)
            void going.then(() => isDone = true)
            await sleep(3000)
            expect([isDone, laptop.read(KICK)]).toEqual([false, 'kick'])
        })
        if (going !== null) {
            expectDone(await going)
        }
        await expectSame({...FILES, [KICK]: 'kick, louder'}, laptop, studio)
    })

    it('what was received and cannot be merged is told of, and the others are merged', async () => {
        const {studio, laptop} = await lab.pair()
        const attic = lab.twin(studio, 'attic')
        await lab.connect(attic, laptop)
        await edit(studio, KICK, 'kick, louder')
        await add(attic, 'Hats/closed.wav', 'closed')
        await lab.sync(attic)
        // Not even a wrong check when it came would do this; a disk could.
        const git = (...args: string[]) => execFileSync('git', [`--git-dir=${journalOf(laptop)}`, ...args], {encoding: 'utf8'}).trim()
        const empty = git('hash-object', '-t', 'tree', '-w', '/dev/null')
        const first = git('rev-list', '--max-parents=0', 'main')
        const change = git('-c', 'user.name=x', '-c', 'user.email=x', 'commit-tree', empty, '-p', first, '-m', 'by hand')
        const strange = '00000000-0000-4000-8000-000000000001'
        git('update-ref', `refs/machines/${strange}`, change)
        const report = await lab.sync(laptop)
        expect(outcomeOf(report, studio)).toMatchObject(ALL_DONE)
        expect(report.machines.find(({name}) => name.includes(strange))).toMatchObject({reached: false, address: '', problem: expect.any(String)})
        expect(laptop.snapshot()).toEqual({...FILES, [KICK]: 'kick, louder', 'Hats/closed.wav': 'closed'})
        expect((await statusOf(laptop)).sharing.unmerged).toHaveLength(1)
    })

    it('only the machines that are named are synced, by name, address or ID, and one that is not known is NOT_FOUND', async () => {
        const studio = await lab.machine('studio')
        const [laptop, attic] = [lab.twin(studio, 'laptop'), lab.twin(studio, 'attic')]
        await lab.connect(laptop, studio, attic)
        for (const word of [attic.name, attic.name.toUpperCase(), attic.id]) {
            expect((await lab.sync(laptop, {machines: [word, word]})).machines.map(({address}) => address)).toEqual([attic.name])
        }
        expect((await lab.sync(laptop, {machines: ['studio']})).machines.map(({address}) => address)).toEqual([studio.name])
        expect(await refusal(lab.sync(laptop, {machines: ['nobody']})))
            .toMatchObject({code: 'NOT_FOUND', message: expect.stringMatching(/nobody.*studio/)})
        expect(await refusal((async () => (await lab.open(laptop)).disconnect('nobody'))())).toMatchObject({code: 'NOT_FOUND'})
    })

    it('connecting the same machine again keeps what is known of it, with its new address', async () => {
        const {studio, laptop} = await lab.pair()
        await lab.sync(laptop)
        const [before] = await peersOf(laptop)
        await connectThrough(laptop, studio, 'exec $real "$@"')
        const [after, ...others] = await peersOf(laptop)
        expect(others).toEqual([])
        expect(after.program).not.toBe(before.program)
        expect(after).toEqual({...before, program: after.program})
    })
})
