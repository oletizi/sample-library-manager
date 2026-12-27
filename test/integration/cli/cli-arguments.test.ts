import fs from "node:fs"
import path from "node:path"
import {matchChange, parseDay} from "@/cli/args"
import {Change} from "@/manager/types"
import {depsWith} from "../manager/library-lab"
import {CliLab, createCliLab, run} from "./cli-lab"

let lab: CliLab
beforeEach(() => {
    lab = createCliLab()
})
afterEach(() => lab.cleanUp())

test('bad usage exits 2, with one JSON error when asked for JSON', async () => {
    await lab.init({'a.wav': 'a'})
    const wrong = [[], ['ls', '--nope'], ['ls', 'a', 'b'], ['mv', 'a.wav'], ['add'], ['mv', 'a.wav', 'b', '--into', 'x'],
        ['log', '--limit'], ['log', '--limit', '0'], ['log', '--limit', '1', '--limit', '2'], ['log', '--since', 'monday'],
        ['log', '--until', '2026-02-30'], ['show', 'abc'], ['show', 'not-a-change'], ['restore', '--to', 'x']]
    for (const argv of wrong) {
        const ran = await lab.cli(...argv)
        expect([argv, ran.code, ran.out]).toEqual([argv, 2, ''])
        expect(ran.err).not.toBe('')
        const json = await lab.cli('--json', ...argv)
        expect([argv, json.code, JSON.parse(json.out).error.code]).toEqual([argv, 2, 'BAD_USAGE'])
    }
})

test('--help and --version print and exit 0, without a library', async () => {
    const help = await lab.ok('--help')
    for (const command of ['init', 'add', 'mv', 'rm', 'record', 'status', 'ls', 'find', 'log', 'show', 'undo', 'redo',
        'restore', 'check', 'machine']) {
        expect(help).toContain(`sample-library ${command}`)
    }
    expect(await lab.ok('help')).toBe(help)
    expect(await lab.ok('log', '--help')).toContain('--since')
    expect(await lab.ok('--version')).toBe('1.0.0')
    expect(JSON.parse(await lab.ok('--version', '--json'))).toEqual({version: '1.0.0'})
})

test('names that look like options, numbers or commands stay as they are', async () => {
    await lab.init({'-weird name.wav': 'w', '007': 'bond', 'help': 'h'})
    await lab.ok('mv', '--', '-weird name.wav', '-odd.wav')
    expect(await lab.ok('ls', '007')).toBe('007')
    expect(await lab.ok('find', 'help')).toBe('help')
    await lab.ok('mv', '007', '0010')
    await lab.ok('rm', '--', '-odd.wav')
    expect(await lab.ok('ls')).toBe('0010\nhelp')
})

test('control characters in names are not sent to the terminal', async () => {
    const name = 'a\u001b[31m\u009bred.wav'
    await lab.init({[name]: 'a'})
    expect(await lab.ok('ls')).toBe('a?[31m?red.wav')
    const json = await lab.ok('ls', '--json')
    expect(json).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/)
    expect(JSON.parse(json)[0].path).toBe(name)
    const missing = await lab.cli('rm', 'no\u001bwhere')
    expect(missing.err).not.toContain('\u001b')
})

test('--since and --until take days, and --until includes the day', async () => {
    await lab.init({'a.wav': 'a'})
    const day = (offset: number): string => {
        const date = new Date()
        date.setDate(date.getDate() + offset)
        const two = (n: number) => String(n).padStart(2, '0')
        return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
    }
    const count = async (...argv: string[]) => JSON.parse(await lab.ok('log', '--json', ...argv)).length
    expect(await count('--since', day(-1), '--until', day(0))).toBe(2)
    expect(await count('--until', day(-1))).toBe(0)
    expect(await count('--since', day(1))).toBe(0)
    // The first of the two: the journal's creation, before the import.
    const {at} = JSON.parse(await lab.ok('log', '--json'))[1]
    expect(new Date(at).toISOString()).toBe(at)
    expect(await count('--since', at)).toBe(2)
    expect(await count('--until', at)).toBe(0)
})

test('a day without a time is local midnight, and --until with one includes it', () => {
    expect(parseDay('since', '2026-03-05')).toEqual(new Date(2026, 2, 5))
    expect(parseDay('until', '2026-03-05')).toEqual(new Date(2026, 2, 6))
    expect(parseDay('until', '2026-03-05T12:30')).toEqual(new Date(2026, 2, 5, 12, 30))
})

test('a change is named by any unique start of its ID', () => {
    const change = (id: string): Change =>
        ({id, at: new Date(), version: 1, kind: 'add', machine: 'm', machineName: 'studio', parents: [], summary: `change ${id}`})
    const changes = [change('abcdef0111'), change('abcdef0222')]
    expect(matchChange('ABCDEF02', changes)).toBe('abcdef0222')
    expect(() => matchChange('abcdef0', changes)).toThrow(expect.objectContaining(
        {code: 'NOT_FOUND', details: ['abcdef0111', 'abcdef0222']}))
    expect(() => matchChange('1234567', changes)).toThrow('no change')
})

test('an unknown change exits 1', async () => {
    await lab.init({'a.wav': 'a'})
    const ran = await lab.cli('undo', '0000000')
    expect(ran.code).toBe(1)
    expect(ran.err).toContain('no change')
})

test('an unexpected error prints its message, and the stack only with DEBUG', async () => {
    await lab.init({'a.wav': 'a'})
    const deps = depsWith({runner: {run: async () => {
        throw new Error('the disk caught fire')
    }}})
    const plain = await run(['log'], lab.env, {deps})
    expect(plain).toMatchObject({code: 1, err: 'the disk caught fire'})
    const json = await run(['log', '--json'], lab.env, {deps})
    expect(JSON.parse(json.out).error).toEqual({code: 'UNEXPECTED', message: 'the disk caught fire', details: []})
    const debugged = await run(['log'], {...lab.env, DEBUG: '1'}, {deps})
    expect(debugged.err).toMatch(/^ +at /m)
})

test('the sources of add, the folder of init and --to are relative to the current folder', async () => {
    lab.write('Music/Samples2/a.wav', 'a')
    const music = path.join(lab.root, 'Music')
    expect((await run(['init', 'Samples2', '--accept-double-space'], lab.env, {cwd: music})).code).toBe(0)
    lab.write('Music/new/b.wav', 'b')
    expect((await run(['add', 'b.wav'], lab.env, {cwd: path.join(music, 'new')})).code).toBe(0)
    expect(await lab.ok('ls')).toBe('a.wav\nb.wav')
    const change = JSON.parse(await lab.ok('log', '--json'))[0].id
    expect((await run(['restore', '--at', change, '--to', 'then'], lab.env, {cwd: music})).code).toBe(0)
    expect(fs.readdirSync(path.join(music, 'then')).sort()).toEqual(['a.wav', 'b.wav'])
})
