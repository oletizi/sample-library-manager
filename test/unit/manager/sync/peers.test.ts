import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {loadMachine, saveMachine} from "@/manager/machine-file"
import {programForRsync, programWords, requireAddress, requireProgram} from "@/manager/addresses"
import {loadPeers, savePeers} from "@/manager/sync/peers"
import {Peer} from "@/manager/sync/types"

let root: string
let file: string

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'peers-'))
    file = path.join(root, 'peers.json')
})
afterEach(() => fs.rmSync(root, {recursive: true, force: true}))

const ID = '0b6f4a52-7f0e-4a9b-9a57-2f1f2f0d1c3e'
const OTHER = '5d1c8a11-3b2a-4c6d-8e9f-0a1b2c3d4e5f'

const studio: Peer = {
    address: 'studio', program: '/opt/node/bin/node /srv/app/dist/cli/main.js',
    machine: {id: ID, name: 'Studio', archive: true},
    lastSync: '2026-03-05T18:30:00.000Z', delivered: 'a'.repeat(40), applied: true, problem: null,
}
const laptop: Peer = {
    address: 'me@laptop.local', program: '~/bin/sample-library', machine: {id: OTHER, name: 'Laptop', archive: false},
    lastSync: null, delivered: null, applied: false, problem: 'No connection',
}

const writeValue = (value: unknown): void => fs.writeFileSync(file, JSON.stringify(value))

describe('peers.json', () => {
    test('is read back as written, and replaced whole', async () => {
        await savePeers(file, [studio, laptop])
        expect(await loadPeers(file)).toEqual([studio, laptop])
        await savePeers(file, [laptop])
        expect(await loadPeers(file)).toEqual([laptop])
        expect(fs.readdirSync(root)).toEqual(['peers.json'])
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({version: 1, peers: [laptop]})
    })

    test('a missing file means no known machines', async () => {
        expect(await loadPeers(file)).toEqual([])
    })

    const holding = (peer: unknown): unknown => ({version: 1, peers: [peer]})
    test.each<[string, unknown]>([
        ['another version', {version: 2, peers: []}],
        ['no version', {peers: []}],
        ['an unknown key', {version: 1, peers: [], more: 1}],
        ['no list', {version: 1, peers: {}}],
        ['an unknown key of a machine', holding({...studio, more: 1})],
        ['an unknown key of its identity', holding({...studio, machine: {...studio.machine, more: 1}})],
        ['a missing key', holding({...studio, problem: undefined})],
        ['a wrong type', holding({...studio, applied: 'yes'})],
        ['an empty name', holding({...studio, machine: {...studio.machine, name: ''}})],
        ['a line break in a name', holding({...studio, machine: {...studio.machine, name: 'a\nb'}})],
        ['a name without end', holding({...studio, machine: {...studio.machine, name: 'x'.repeat(1_000_000)}})],
        ['an ID that is none', holding({...studio, machine: {...studio.machine, id: 'x'}})],
        ['a date that is none', holding({...studio, lastSync: 'yesterday'})],
        ['a number for a date', holding({...studio, lastSync: '1'})],
        ['a date in words', holding({...studio, lastSync: 'March 5'})],
        ['a day without a time', holding({...studio, lastSync: '2026-03-05'})],
        ['a date not as it is written', holding({...studio, lastSync: '2026-03-05T18:30:00Z'})],
        ['a day that does not exist', holding({...studio, lastSync: '2026-02-30T00:00:00.000Z'})],
        ['a change that is none', holding({...studio, delivered: 'HEAD'})],
        ['a malformed address', holding({...studio, address: '-oProxyCommand=x'})],
        ['a malformed program', holding({...studio, program: 'a; rm b'})],
        ['one machine twice', {version: 1, peers: [studio, {...laptop, machine: studio.machine}]}],
        ['not an object', []],
    ])('is refused with %s', async (_, value) => {
        writeValue(value)
        await expect(loadPeers(file)).rejects.toMatchObject({code: 'BAD_RECORD', details: [file]})
    })

    test('is refused when it is not JSON, or cannot be read as a file', async () => {
        fs.writeFileSync(file, '{')
        await expect(loadPeers(file)).rejects.toMatchObject({code: 'BAD_RECORD'})
        await expect(loadPeers(root)).rejects.toMatchObject({code: 'BAD_RECORD'})
    })

    test('nothing is written that would not be read', async () => {
        await savePeers(file, [studio])
        await expect(savePeers(file, [{...studio, address: '-x'}])).rejects.toMatchObject({code: 'PEER_FAILED'})
        await expect(savePeers(file, [{...studio, program: ''}])).rejects.toMatchObject({code: 'PEER_FAILED'})
        await expect(savePeers(file, [studio, studio])).rejects.toMatchObject({code: 'BAD_RECORD'})
        expect(await loadPeers(file)).toEqual([studio])
    })
})

describe('what is given to SSH', () => {
    test.each(['studio', 'me@studio.local', 'a_b-c.d', '10.0.0.2', '_x'])('takes the address %j', address => {
        expect(() => requireAddress(address)).not.toThrow()
    })

    test.each(['', '-oProxyCommand=x', '.hidden', '@host', 'a b', 'host;ls', 'host:22', 'ssh://host', 'host\n', '$x',
        'a@-Fconf', 'a@', 'a@b@c', 'a@.b', 'a@@b'])(
        'refuses the address %j', address => {
            expect(() => requireAddress(address)).toThrow(expect.objectContaining({code: 'PEER_FAILED'}))
            expect(() => requireAddress(address)).toThrow(/SSH config/)
        })

    test.each(['sample-library', '/opt/node/bin/node /srv/app/main.js', '~/bin/s', './s --a=1,2 x@y %h +1:2',
        '"/Volumes/My Disk/run.sh"', "'/Volumes/My Disk/run.sh'", '/opt/node/bin/node "/Volumes/My Disk/main.js"',
        "env CONFIG='/Volumes/My Disk/c.json' /opt/node/bin/node '/Volumes/My Disk/main.js'", '/Volumes/"My Disk"/run.sh'])(
        'takes the program %j', program => {
            expect(() => requireProgram(program)).not.toThrow()
        })

    test.each(['', '-x', ' s', 'a;b', 'a|b', 'a&b', '$(a)', '`a`', 'a\\b', 'a\nb', 'a > b', 's\n',
        'a "b', "a 'b", `a "b'`, 'a ""', "''", '"-x"', "'-x'", '" s"', '"~/bin/s"', 'a "$(b)"', 'a "`b`"', 'a "$b"', 'a "b\\"', 'a "b\nc"',
        "a 'b;c'", `a 'b'\\''c'`, 'a "b";c', `a "b"'c`])(
        'refuses the program %j', program => {
            expect(() => requireProgram(program)).toThrow(expect.objectContaining({code: 'PEER_FAILED'}))
            expect(() => requireProgram(program)).toThrow(/path with spaces in quotes.*script on the other machine/)
        })
})

describe('a program with quotes', () => {
    const program = `env A="/My  Disk/c.json" ~/bin/node '/My Disk/~/main.js'`

    test('is taken apart as a shell does', () => {
        expect(programWords(program)).toEqual(['env', 'A=/My  Disk/c.json', '~/bin/node', '/My Disk/~/main.js'])
        expect(programWords('sample-library')).toEqual(['sample-library'])
    })

    test('means the same to a shell in the form for rsync, which has no quotes', () => {
        expect(programForRsync(program)).toBe('env A=/My\\ \\ Disk/c.json ~/bin/node /My\\ Disk/\\~/main.js')
        expect(programForRsync('/opt/node/bin/node ~/main.js')).toBe('/opt/node/bin/node ~/main.js')
    })
})

describe('machine.json', () => {
    const machine = {version: 2, id: ID, name: 'Studio', sharesBlocks: true, archive: false} as const

    test('is read back as written', async () => {
        await saveMachine(file, machine)
        expect(await loadMachine(file)).toEqual(machine)
        await saveMachine(file, {...machine, archive: true})
        expect(await loadMachine(file)).toEqual({...machine, archive: true})
    })

    test.each<[string, unknown]>([
        ['an unknown key', {...machine, more: 1}],
        ['another version', {...machine, version: 3}],
        ['no role', {...machine, archive: undefined}],
        ['a role that is no flag', {...machine, archive: 'yes'}],
    ])('is refused with %s', async (_, value) => {
        writeValue(value)
        await expect(loadMachine(file)).rejects.toMatchObject({code: 'BAD_RECORD'})
    })

    test.each(['', '  ', 'a\nb', 'x'.repeat(256)])('with the name %j is refused, and the message tells the rule for names', async name => {
        writeValue({...machine, name})
        await expect(loadMachine(file)).rejects.toMatchObject({
            code: 'BAD_RECORD', message: expect.stringMatching(/1 to 255 characters.*line breaks/),
        })
    })

    test('of version 1 is refused, with a message that says so', async () => {
        writeValue({version: 1, id: ID, name: 'Studio', sharesBlocks: true})
        await expect(loadMachine(file)).rejects.toMatchObject({
            code: 'BAD_RECORD', message: expect.stringContaining('earlier version'),
        })
    })
})
