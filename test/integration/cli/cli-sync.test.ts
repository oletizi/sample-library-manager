/** Syncing on the command line: what it prints, what it exits with, and what it does not understand. */
import fs from "node:fs"
import path from "node:path"
import {put} from "../sync/audio-lab"
import {LAB_TIMEOUT, LabMachine, createMachineLab, MachineLab} from "../sync/machine-lab"
import {edit} from "../manager/twin-lab"
import {add, changePeer, createSyncLab, KICK, lose, peersOf, SyncLab} from "../sync/sync-lab"
import {NOT_LISTENING} from "../sync/ssh-lab"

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

async function ok(machine: LabMachine, ...argv: readonly string[]): Promise<string> {
    const {code, out, err} = await lab.cli(machine, ...argv)
    expect([argv, code, err]).toEqual([argv, 0, expect.stringMatching(/^(Sending|Fetching|$)/)])
    return out
}

test('connect tells who answered and what to do next; disconnect forgets it', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.twin(studio, 'laptop')
    await (await studio.open()).setArchive(true)
    const out = await ok(laptop, 'connect', studio.name, '--program', studio.peer.program)
    expect(out).toContain(`Connected to studio (${studio.name}), which keeps every version of all audio`)
    expect(out).toContain('sample-library sync')
    expect(await peersOf(laptop)).toMatchObject([{address: studio.name, program: studio.peer.program}])
    expect(JSON.parse(await ok(laptop, 'connect', studio.name, '--program', studio.peer.program, '--json')))
        .toMatchObject({address: studio.name, machine: {id: studio.id, name: 'studio', archive: true}})
    expect(await ok(laptop, 'status')).toMatch(/studio \(studio-\d+\), archive/)
    expect(await ok(laptop, 'disconnect', 'studio')).toContain('no longer known')
    expect(await peersOf(laptop)).toEqual([])
    expect(await ok(laptop, 'status')).not.toContain('studio')
})

test('without --program the one that is found there is started, and the error says what to do if there is none', async () => {
    const studio = await lab.machine('studio')
    const laptop = lab.twin(studio, 'laptop')
    const {code, err} = await lab.cli(laptop, 'connect', studio.name)
    expect(code).toBe(1)
    expect(err).toContain('sample-library peer hello')
    expect(err).toContain('--program')
})

test('sync tells what was done with each machine, and exits with 0 only if all was', async () => {
    const {studio, laptop} = await lab.pair()
    await add(laptop, 'Hats/closed.wav', 'closed')
    await edit(studio, KICK, 'kick, louder')
    const first = await lab.cli(laptop, 'sync')
    expect(first.code).toBe(0)
    expect(first.err).toMatch(/Sending to studio: 1 of 1 files/)
    expect(first.err).toMatch(/Fetching from studio: 1 of 1 files/)
    expect(first.out).toMatch(/studio.*: its changes are here.*it has received yours, and shows them once sync is run there/)
    expect(first.out).toContain('1 file of audio fetched, 1 sent')
    expect(first.out).toContain('1 sample changed here')
    expect(await ok(laptop, 'sync')).toContain('Nothing changed here')

    const status = await ok(laptop, 'status')
    expect(status).toMatch(/studio.*last sync \d{4}-\d\d-\d\d \d\d:\d\d/)
    expect(status).toContain('Nothing unrecorded.')
    await add(laptop, 'Hats/open.wav', 'open')
    expect(await ok(laptop, 'status')).toMatch(/1 change .*no other machine has.*sample-library sync/)
    expect(await ok(studio, 'status')).toContain(laptop.name)
})

test('trouble is told with what to do, and exits with 4', async () => {
    const {studio, laptop} = await lab.pair()
    await edit(studio, KICK, 'kick, louder')
    lose(studio, 'kick, louder')
    const missing = await lab.cli(laptop, 'sync')
    expect(missing.code).toBe(4)
    expect(missing.out).toMatch(/audio.*\(1\):\n {2}Drums\/kick\.wav/)
    const status = await ok(laptop, 'status')
    // Told once, as what it is.
    expect(status.match(/Drums\/kick\.wav/g)).toHaveLength(1)
    await changePeer(laptop, studio, {address: NOT_LISTENING})
    const away = await lab.cli(laptop, 'sync', 'studio')
    expect(away.code).toBe(4)
    expect(away.out).toMatch(/studio.*not reached/)
    expect(away.out).toContain('Connection refused')
    expect(await ok(laptop, 'status')).toMatch(/the last attempt failed/)
})

test('a file of the owner that was kept exits with 4', async () => {
    const {studio, laptop} = await lab.pair()
    await edit(studio, KICK, 'kick, louder')
    laptop.write(KICK, 'mine')
    const {code, out} = await lab.cli(laptop, 'sync')
    expect(code).toBe(4)
    expect(out).toContain(KICK)
    expect(out).toContain('see status')
})

test('with no machine known it says how to connect one, and with a wrong name which there are', async () => {
    const studio = await lab.machine('studio')
    expect(await lab.cli(studio, 'sync')).toMatchObject({code: 4, out: expect.stringContaining('sample-library connect <address>')})
    const laptop = lab.twin(studio, 'laptop')
    await lab.connect(laptop, studio)
    const {code, err} = await lab.cli(laptop, 'sync', 'nobody')
    expect(code).toBe(1)
    expect(err).toMatch(/nobody.*studio/)
})

test('check only lists old versions that are not here if other machines are known; on an archive and on a machine alone they are a problem', async () => {
    const {studio, laptop} = await lab.pair()
    await edit(laptop, KICK, 'kick, louder')
    await edit(laptop, KICK, 'kick, just right')
    await lab.cli(laptop, 'sync')
    await lab.cli(studio, 'sync')
    const ordinary = await lab.cli(studio, 'check')
    expect(ordinary.code).toBe(0)
    expect(ordinary.out).toMatch(/Everything is in order\.[^]*older versions[^]*--all-versions \(1\)/i)
    await (await studio.open()).setArchive(true)
    const archive = await lab.cli(studio, 'check')
    expect(archive.code).toBe(1)
    expect(archive.out).toMatch(/older versions/i)
    await (await studio.open()).setArchive(false)
    expect((await lab.cli(studio, 'check')).code).toBe(0)
    // Then nobody else can have them.
    await lab.cli(studio, 'disconnect', laptop.name)
    const alone = await lab.cli(studio, 'check')
    expect([alone.code, alone.out]).toEqual([1, expect.stringMatching(/older versions/i)])
})

test('check goes by whether old versions count when it tells of them, also if there are other problems', async () => {
    const {studio, laptop} = await lab.pair()
    await edit(laptop, KICK, 'kick, louder')
    await edit(laptop, KICK, 'kick, just right')
    await lab.cli(laptop, 'sync')
    await lab.cli(studio, 'sync')
    lose(studio, 'snare')
    const {code, out} = await lab.cli(studio, 'check')
    expect([code, out]).toEqual([1, expect.stringMatching(/Only for your information: audio of older versions/)])
    expect(out).not.toContain('undo and restore cannot')
    await (await studio.open()).setArchive(true)
    expect((await lab.cli(studio, 'check')).out).toContain('undo and restore cannot')
})

test.each([
    ['damaged', (file: string) => fs.writeFileSync(file, '{"version":1')],
    ['not a list', (file: string) => fs.writeFileSync(file, '[]')],
    ['a folder', (file: string) => {
        fs.rmSync(file)
        fs.mkdirSync(file)
    }],
])('check tells of a list of machines that is %s, and checks all else', async (_, spoil) => {
    const {studio, laptop} = await lab.pair()
    await edit(laptop, KICK, 'kick, louder')
    await edit(laptop, KICK, 'kick, just right')
    await lab.cli(laptop, 'sync')
    await lab.cli(studio, 'sync')
    lose(studio, 'snare')
    const file = path.join(studio.data, 'peers.json')
    spoil(file)
    const {code, out} = await lab.cli(studio, 'check')
    expect(code).toBe(1)
    expect(out).toContain(file)
    expect(out).toMatch(/sample-library connect <address>/)
    expect(out).toMatch(/Stored audio that is missing \(1\)/)
    // Nobody knows whether another machine has them.
    expect(out).toContain('undo and restore cannot')
    lose(studio, 'kick, louder')
    put(studio, ['snare', 'kick, louder'])
    expect((await lab.cli(studio, 'check')).code).toBe(1)
})

test('what cannot be previewed or understood is bad usage', async () => {
    const studio = await lab.machine('studio')
    for (const argv of [['sync', '--dry-run'], ['connect', 'x', '--dry-run'], ['disconnect', 'x', '--dry-run'], ['connect'], ['disconnect'],
        ['connect', 'x', 'y'], ['sync', '--program', 'x'], ['connect', 'x', '--all-versions'], ['sync', '']]) {
        expect([argv, (await lab.cli(studio, ...argv)).code]).toEqual([argv, 2])
    }
    // An address cannot be an option for ssh.
    const odd = await lab.cli(studio, 'connect', '--json', '--', '-oProxyCommand=x')
    expect([odd.code, JSON.parse(odd.out).error.code]).toEqual([1, 'PEER_FAILED'])
    const help = await ok(studio, '--help')
    for (const usage of ['sync [machines..]', 'connect <address>', 'disconnect <machine>']) {
        expect(help).toContain(usage)
    }
})
