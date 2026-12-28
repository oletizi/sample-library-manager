/** Behaviour that came out of using the command line. */
import fs from "node:fs"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {depsWith} from "../manager/library-lab"
import {CliLab, createCliLab, run} from "./cli-lab"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'pad.wav': 'pad'}

let lab: CliLab
beforeEach(() => {
    lab = createCliLab()
})
afterEach(() => lab.cleanUp())

const at = (name: string): string => path.join(lab.folder, name)

test('a yes-or-no option with any other value exits 2 and does nothing', async () => {
    await lab.init(FILES)
    const before = lab.snapshot()
    for (const name of ['yes', 'dry-run', 'json', 'help', 'version', 'accept-double-space']) {
        for (const value of ['1', 'yes', 'TRUE', '']) {
            const argv = [name === 'accept-double-space' ? 'init' : 'rm', 'pad.wav', `--${name}=${value}`]
            const ran = await lab.cli(...argv)
            expect([argv, ran.code]).toEqual([argv, 2])
            expect(ran.err).toContain(`--${name}`)
        }
    }
    expect(lab.snapshot()).toEqual(before)
    await lab.ok('rm', 'pad.wav', '--dry-run=true')
    expect(lab.snapshot()).toEqual(before)
    await lab.ok('rm', 'pad.wav', '--dry-run=false')
    expect(Object.keys(lab.snapshot())).not.toContain('pad.wav')
})

test('a name beginning with a dash is named as typed, with the way to give it', async () => {
    await lab.init(FILES)
    const ran = await lab.cli('mv', '-dash.wav', 'x.wav')
    expect(ran.code).toBe(2)
    expect(ran.err).toContain('-dash.wav')
    expect(ran.err).toContain('put -- before')
    expect(ran.err).not.toContain('d, a, s, h')
})

test('check lists samples that are absent from the folder and does not call everything in order', async () => {
    await lab.init(FILES)
    // Only the first line: on a disk that cannot share space, check says that too.
    expect((await lab.ok('check')).split('\n')[0]).toBe('Everything is in order.')
    fs.rmSync(at('pad.wav'))
    fs.writeFileSync(at('Drums/kick.wav'), 'louder kick')
    const printed = await lab.ok('check')
    expect(printed).not.toContain('Everything is in order')
    expect(printed).toContain('The stored audio and the history are in order.')
    expect(printed).toMatch(/Missing from the folder.*sample-library rm.*\n {2}pad\.wav/)
    expect(printed).toMatch(/Edited but not recorded.*sample-library record.*\n {2}Drums\/kick\.wav/)
    expect(JSON.parse(await lab.ok('check', '--json'))).toMatchObject({ok: true, absent: ['pad.wav']})
    expect(await lab.ok('check', '--help')).toContain('compare the folder')
})

test('init connects to a library that is there when none is configured', async () => {
    await lab.init(FILES)
    fs.rmSync(lab.config)
    const before = lab.snapshot()
    const head = fs.readFileSync(`${lab.folder}.library-data/journal/refs/heads/main`, 'utf8')
    const connected = await lab.ok('init', lab.folder)
    expect(connected).toContain('existing library')
    expect(connected).toContain('3 samples')
    expect(JSON.parse(fs.readFileSync(lab.config, 'utf8'))).toEqual({version: 1, folder: lab.folder})
    expect(lab.snapshot()).toEqual(before)
    expect(fs.readFileSync(`${lab.folder}.library-data/journal/refs/heads/main`, 'utf8')).toBe(head)

    const again = await lab.cli('init', 'Samples')
    expect(again.code).toBe(0)
    expect(again.out).toContain('already')
})

test('init gives the error of a damaged library and leaves the config unwritten', async () => {
    await lab.init(FILES)
    fs.rmSync(lab.config)
    fs.rmSync(`${lab.folder}.library-data/machine.json`)
    const refused = await lab.cli('init', lab.folder, '--json')
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out).error.message).toContain('machine.json')
    expect(fs.existsSync(lab.config)).toBe(false)
})

test('mv of one sample to a name ending in a slash is refused with the path probably meant', async () => {
    await lab.init({'007': 'bond', 'Drums/kick.wav': 'kick'})
    const refused = await lab.cli('mv', '007', 'NewFolder/')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('Did you mean: sample-library mv 007 NewFolder/007')
    expect(lab.snapshot()).toHaveProperty(['007'])
    await lab.ok('mv', 'Drums/', 'Kits/')
    expect(await lab.ok('ls', 'Kits')).toBe('Kits/kick.wav')
})

test('an error does not repeat what its message says, and JSON keeps the details', async () => {
    await lab.init(FILES)
    const ran = await lab.cli('rm', 'absent')
    expect(ran.err.split('\n')).toHaveLength(1)
    expect(JSON.parse((await lab.cli('rm', 'absent', '--json')).out).error.details).toEqual(['absent'])
})

test('previews and show are sorted by path, numbers by their value', async () => {
    await lab.init({'k/kick 10.wav': 'ten', 'k/kick 2.wav': 'two', 'k/Kick 1.wav': 'one'})
    const wanted = ['k/Kick 1.wav', 'k/kick 2.wav', 'k/kick 10.wav']
    const named = (text: string, start: string) => text.split('\n').map(line => line.trim())
        .filter(line => line.startsWith(start)).map(line => line.slice(start.length).split(' -> ')[0])
    expect(named(await lab.ok('mv', 'k', 'm', '--dry-run'), 'move ')).toEqual(wanted)
    await lab.ok('rm', 'k')
    const [{id}] = JSON.parse(await lab.ok('log', '--json'))
    expect(named(await lab.ok('show', id), 'delete ')).toEqual(wanted)
    expect(named(await lab.ok('undo', id), 'restore ')).toEqual(wanted)
})

test('status lists a file in one group only', async () => {
    await lab.init(FILES)
    lab.write('Samples/pad.wav', 'second pad')
    await lab.ok('record')
    const [{id}] = JSON.parse(await lab.ok('log', '--json'))
    lab.write('Samples/pad.wav', 'third pad')
    await lab.cli('undo', id)
    fs.rmSync(at('Drums/snare.wav'))
    fs.symlinkSync(lab.config, at('Drums/snare.wav'))
    await lab.cli('mv', 'Drums/kick.wav', 'kick.wav')
    expect(JSON.parse(await lab.ok('status', '--json')).waiting).toContain('pad.wav')
    const printed = await lab.ok('status')
    for (const name of ['  pad.wav', '  Drums/snare.wav']) {
        expect([name, printed.split('\n').filter(line => line === name)]).toEqual([name, [name]])
    }
    expect(printed).not.toContain('Not up to date')
})

test('help for a command, an empty log, and what may take long', async () => {
    lab.write('Samples/a.wav', 'a')
    const made = await lab.cli('init', lab.folder, '--accept-double-space')
    expect(made.err).toContain('long time')
    expect((await lab.cli('check')).err).toContain('long time')
    expect(await lab.ok('help', 'rm')).toBe(await lab.ok('rm', '--help'))
    expect((await lab.cli('help', 'synchronize')).code).toBe(2)
    const none = await lab.cli('log', '--until', '2001-01-01')
    expect(none).toMatchObject({code: 0, out: '', err: 'No changes match.'})
    expect(await run(['log', '--until', '2001-01-01', '--json'], lab.env)).toMatchObject({out: '[]'})
    fs.rmSync(lab.config)
    expect((await lab.cli('init', lab.folder)).err).toBe('')
})

test('mv to where the sample is says so instead of suggesting nonsense', async () => {
    await lab.init({'x.wav': 'x', 'D/k.wav': 'k', 'D/E/m.wav': 'm'})
    const before = lab.snapshot()
    for (const [from, to] of [['x.wav', 'x.wav/'], ['x.wav', './'], ['D/k.wav', 'D/'], ['D/k.wav', 'D'], ['D/E', 'D'], ['D', 'D/']]) {
        const refused = await lab.cli('mv', from, to)
        expect({from, to, code: refused.code, err: refused.err}).toEqual({from, to, code: 1,
            err: expect.stringMatching(/already/)})
        expect(refused.err).not.toContain('Did you mean')
    }
    expect((await lab.cli('mv', 'x.wav', 'X.wav/')).err).toContain('Did you mean: sample-library mv x.wav X.wav')
    expect((await lab.cli('mv', 'D', 'D/E')).err).toContain('into itself')
    expect(lab.snapshot()).toEqual(before)
})

test('an option without a value that is given twice has to say the same', async () => {
    await lab.init({'a.wav': 'a'})
    for (const words of [['--dry-run', '--dry-run=false'], ['--dry-run=false', '--dry-run'], ['--dry-run', '--dry-run', 'false']]) {
        const {code, err} = await lab.cli('rm', 'a.wav', ...words)
        expect({words, code, err}).toEqual({words, code: 2, err: expect.stringContaining('--dry-run')})
    }
    expect(await lab.ok('rm', 'a.wav', '--dry-run', '--dry-run=true')).toContain('Dry run')
    expect(Object.keys(lab.snapshot())).toEqual(['a.wav'])
})

test('log shows the changes of one machine, and show names it', async () => {
    lab.write('Samples/a.wav', 'a')
    await lab.ok('init', lab.folder, '--accept-double-space', '--name', 'Studio Mac')
    await lab.ok('mv', 'a.wav', 'b.wav')
    const count = async (machine: string): Promise<number> =>
        JSON.parse(await lab.ok('log', '--json', '--machine', machine)).length
    const [change] = JSON.parse(await lab.ok('log', '--json'))
    expect(change.machineName).toBe('Studio Mac')
    expect(await count('studio mac')).toBe(3)
    expect(await count(change.machine)).toBe(3)
    expect(await count('Studio')).toBe(0)
    expect(await lab.ok('show', change.id)).toContain('machine Studio Mac')
    expect(await lab.ok('log', '--help')).toContain('--machine')
})

test('below an error there is one line for each detail, a name with a line break too, without what the message has already', async () => {
    await lab.init({'a.wav': 'a'})
    const failing = new ManagerError('UNREACHABLE', 'No connection: refused by it', ['refused by it', '', ' odd\nname\u0007 '])
    const deps = depsWith({runner: {run: () => Promise.reject(failing)}})
    expect((await run(['ls'], lab.env, {deps})).err.split('\n')).toEqual(['No connection: refused by it', ' odd?name? '])
})
