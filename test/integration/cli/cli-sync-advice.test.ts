/** What is said of other machines, and where they can help: whether it is true, and whether what it advises works. */
import fs from "node:fs"
import path from "node:path"
import {Connected} from "@/manager/sync/types"
import {ApplyStep} from "@/manager/sample-library"
import {damage} from "../manager/import-lab"
import {filesIn, stoppingAt} from "../manager/library-lab"
import {edit, machineOf} from "../manager/twin-lab"
import {withProgram} from "../sync/audio-lab"
import {cliWith} from "../sync/join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "../sync/machine-lab"
import {createSyncLab, expectSame, FILES, KICK, peersOf, SyncLab} from "../sync/sync-lab"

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

const [LOUDER, RIGHT] = ['kick, louder', 'kick, just right']

describe('connect to an address where a machine is known', () => {
    const connect = async (from: LabMachine, {peer: {address, program}}: Pick<LabMachine, 'peer'>): Promise<{out: string; answer: Connected}> => {
        const words = ['connect', address, '--program', program]
        const before = fs.readFileSync(path.join(from.data, 'peers.json'))
        const {code, out, err} = await lab.cli(from, ...words)
        expect([code, err]).toEqual([0, ''])
        // The same again with --json, from the same beginning.
        fs.writeFileSync(path.join(from.data, 'peers.json'), before)
        return {out, answer: JSON.parse((await lab.cli(from, ...words, '--json')).out)}
    }
    const setArchive = async (machine: LabMachine, archive: boolean): Promise<void> => (await machine.open()).setArchive(archive)

    it('refuses this machine itself, and a program of another version, without words that only the program needs', async () => {
        const {studio, laptop} = await lab.pair()
        const self = await lab.cli(laptop, 'connect', laptop.name, '--program', laptop.peer.program)
        expect([self.code, self.err]).toEqual([1, expect.stringContaining('This machine has the same ID as the one that asks')])
        expect(self.err.split('\n')).not.toContain('same-id')

        const old = withProgram(machines, studio, `old-${studio.name}`, `$real "$@" | sed 's/"protocol":2/"protocol":1/'`)
        const other = await lab.cli(laptop, 'connect', old.peer.address, '--program', old.peer.program)
        expect([other.code, other.err.split('\n')]).toEqual([1, [expect.stringMatching(/speaks version 1 .*Update sample-library/)]])
    })

    it('says that another one answers and takes its place, and that the archive is gone with it, as sync does', async () => {
        const {studio, laptop} = await lab.pair()
        await setArchive(studio, true)
        await lab.connect(laptop, studio)
        const fresh = lab.twin(studio, 'fresh')
        await setArchive(fresh, false)
        fs.copyFileSync(fresh.config, studio.config)
        const peers = path.join(laptop.data, 'peers.json')
        const before = fs.readFileSync(peers)

        const {out, answer} = await connect(laptop, studio)
        expect(answer.note).toMatch(/^Another machine answers at studio-\d+ than before: it is now "fresh-\d+", with a new ID\..*"studio"/)
        expect(answer.note).toContain(`There is no longer an archive at ${studio.name}`)
        expect(answer.note).toContain('sample-library machine --archive')
        expect(out).toContain(answer.note)
        expect((await peersOf(laptop)).map(({machine}) => machine.id)).toEqual([machineOf(fresh)])

        fs.writeFileSync(peers, before)
        const report = await (await lab.open(laptop)).sync()
        expect(report.machines.map(({note}) => note)).toEqual([answer.note])
    })

    it('says nothing of an archive if none was lost, and nothing at all if the same machine answers', async () => {
        const {studio, laptop} = await lab.pair()
        const same = await connect(laptop, studio)
        expect([same.answer.note, same.out.split('\n').length]).toEqual([null, 2])
        const fresh = lab.twin(studio, 'fresh')
        fs.copyFileSync(fresh.config, studio.config)
        const {answer: {note}} = await connect(laptop, studio)
        expect(note).toContain('Another machine answers')
        expect(note).not.toContain('archive')
    })

    it('says so too if the same machine is an archive no more', async () => {
        const {studio, laptop} = await lab.pair()
        await setArchive(studio, true)
        await lab.connect(laptop, studio)
        await setArchive(studio, false)
        const {note} = (await connect(laptop, studio)).answer
        expect(note).toMatch(/^There is no longer an archive at studio/)
        expect((await connect(laptop, studio)).answer.note).toBeNull()
    })

    it('does not call a machine new that was known at another address', async () => {
        const {studio, laptop} = await lab.pair()
        const attic = lab.twin(studio, 'attic')
        await lab.connect(laptop, attic)
        const front = withProgram(machines, studio, 'moved', `SAMPLE_LIBRARY_CONFIG='${attic.config}'; export SAMPLE_LIBRARY_CONFIG`, 'exec $real "$@"')
        await lab.connect(laptop, front)
        fs.copyFileSync(attic.config, studio.config)
        const {note} = (await connect(laptop, front)).answer
        expect(note).toMatch(/it is now "attic-\d+", which was known here at attic-\d+\. It takes the place of "studio"/)
        expect(note).not.toContain('new ID')
        expect((await peersOf(laptop)).map(({machine: {id}, program}) => [id, program])).toEqual([[attic.id, front.peer.program]])
    })
})

describe('undo of a change from another machine, whose older audio is not here', () => {
    async function lastEditHere(): Promise<{studio: LabMachine; laptop: LabMachine; undo: readonly string[]}> {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, LOUDER)
        const change = await edit(studio, KICK, RIGHT)
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        return {studio, laptop, undo: ['undo', change]}
    }

    it('says that it is not on this machine and what fetches it, and that works', async () => {
        const {laptop, undo} = await lastEditHere()
        const {code, err} = await lab.cli(laptop, ...undo)
        expect(code).toBe(1)
        expect(err).toContain(`audio that is not on this machine, of 1 sample, such as "${KICK}"`)
        expect(err).toContain('sample-library sync --all-versions')
        expect(err).not.toMatch(/damaged|check/)
        expect(laptop.read(KICK)).toBe(RIGHT)
        expect((await lab.cli(laptop, 'sync', '--all-versions')).code).toBe(0)
        expect((await lab.cli(laptop, ...undo)).code).toBe(0)
        expect(laptop.read(KICK)).toBe(LOUDER)
    })

    it('if it is here but damaged, says so, and check and that sync bring a sound copy', async () => {
        const {laptop, undo} = await lastEditHere()
        expect((await lab.cli(laptop, 'sync', '--all-versions')).code).toBe(0)
        damage(laptop, LOUDER)
        const {code, err} = await lab.cli(laptop, ...undo)
        expect([code, err]).toEqual([1, expect.stringMatching(/stored audio that is damaged, of 1 sample.*sample-library check.*sync --all-versions/)])
        expect(err).not.toContain('not on this machine')
        expect((await lab.cli(laptop, 'check')).code).toBe(1)
        expect((await lab.cli(laptop, 'sync', '--all-versions')).code).toBe(0)
        expect((await lab.cli(laptop, ...undo)).code).toBe(0)
        expect(laptop.read(KICK)).toBe(LOUDER)
    })
})

describe('a change that was recorded and stopped before the folder followed', () => {
    const STEP: ApplyStep = 'committed'

    it.each(['sync', 'import'])('%s is among what is said to finish it, by the error and by status, and does', async command => {
        const {studio, laptop} = await lab.pair()
        const {code, err} = await cliWith(machines, laptop, stoppingAt(STEP), 'mv', KICK, 'Kits/kick.wav')
        const named = new RegExp(`next add, mv, [a-z, ]*\\b${command}\\b[a-z, ]* finishes`)
        expect([code, err]).toEqual([4, expect.stringMatching(named)])
        expect((await lab.cli(laptop, 'status')).out).toMatch(named)
        expect(laptop.has(KICK)).toBe(true)
        const old = path.join(laptop.root, 'outside/old')
        fs.cpSync(studio.folder, old, {recursive: true})
        const words = command === 'sync' ? ['sync'] : ['import', old, '--leave', '.']
        expect((await lab.cli(laptop, ...words)).code).toBe(0)
        const {[KICK]: kick, ...others} = FILES
        expect(filesIn(laptop.folder)).toEqual({...others, 'Kits/kick.wav': kick})
        expect((await lab.cli(laptop, 'status')).out).not.toMatch(named)
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        expect((await lab.cli(studio, 'sync')).code).toBe(0)
        await expectSame({...others, 'Kits/kick.wav': kick}, studio, laptop)
    })
})
