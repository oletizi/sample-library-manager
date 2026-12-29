import fs from "node:fs"
import path from "node:path"
import {withLock} from "@/manager/lock"
import {depsWith} from "../manager/library-lab"
import {openLibrary} from "@/manager/sample-library"
import {CliLab, createCliLab} from "./cli-lab"

let lab: CliLab
beforeEach(async () => {
    lab = createCliLab()
    await lab.init({'a.wav': 'a'})
})
afterEach(() => lab.cleanUp())

const data = (): string => `${lab.folder}.library-data`
const machine = async (): Promise<unknown> => JSON.parse(await lab.ok('machine', '--json'))

test('machine shows the name, ID and role', async () => {
    const shown = await machine()
    expect(shown).toEqual({id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: expect.any(String), archive: false})
    const {id, name} = JSON.parse(fs.readFileSync(path.join(data(), 'machine.json'), 'utf8'))
    expect(shown).toMatchObject({id, name})
    expect(await lab.ok('machine')).toBe(`Name: ${name}\nID: ${id}\nRole: ordinary`)
})

test('the role that --archive sets is there when the library is opened again', async () => {
    expect(await lab.ok('machine', '--archive')).toContain('Role: archive')
    expect(await machine()).toMatchObject({archive: true})
    const library = await openLibrary(lab.folder, depsWith())
    expect(await library.machine()).toMatchObject({archive: true})
    expect(JSON.parse(await lab.ok('machine', '--no-archive', '--json'))).toMatchObject({archive: false})
    expect(await library.machine()).toMatchObject({archive: false})
})

test('the role cannot be set while a sync has its lock, and nothing is changed', async () => {
    const lock = path.join(data(), 'sync.lock')
    await withLock(lock, 'syncing', async () => {
        const refused = await lab.cli('machine', '--archive', '--json')
        expect(refused.code).toBe(1)
        expect(JSON.parse(refused.out).error).toMatchObject({code: 'LOCKED', details: [lock]})
        expect(JSON.parse(refused.out).error.message).toContain('for syncing (process ')
        // Showing takes no lock.
        expect(await machine()).toMatchObject({archive: false})
    })
    await lab.ok('machine', '--archive')
    expect(await machine()).toMatchObject({archive: true})
})

test('setting the role does not wait for the library lock', async () => {
    await withLock(path.join(data(), 'lock'), 'moving samples', async () => {
        await lab.ok('machine', '--archive')
    })
    expect(await machine()).toMatchObject({archive: true})
})

test('both roles at once, a preview, or an argument are bad usage', async () => {
    for (const argv of [['--archive', '--no-archive'], ['--archive', '--dry-run'], ['--no-archive', '--dry-run'], ['x']]) {
        const ran = await lab.cli('machine', ...argv)
        expect([argv, ran.code]).toEqual([argv, 2])
    }
    expect(await machine()).toMatchObject({archive: false})
})

test.each([['--archive=false'], ['--archive', 'false'], ['--no-archive=false'], ['--no-archive', 'false']])(
    '%s is refused, with the two forms that there are', async (...argv) => {
        const refused = await lab.cli('machine', ...argv, '--json')
        expect(refused.code).toBe(2)
        expect(JSON.parse(refused.out).error).toMatchObject({
            code: 'BAD_USAGE', message: expect.stringMatching(/machine --archive.*machine --no-archive/),
        })
        expect(await machine()).toMatchObject({archive: false})
    })

test('=true says the same as the flag alone', async () => {
    await lab.ok('machine', '--archive=true')
    expect(await machine()).toMatchObject({archive: true})
    await lab.ok('machine', '--no-archive', 'true')
    expect(await machine()).toMatchObject({archive: false})
})

test('help tells of it', async () => {
    expect(await lab.ok('--help')).toContain('sample-library machine')
    const help = await lab.ok('machine', '--help')
    expect(help).toContain('--archive')
    expect(help).toContain('--no-archive')
})
