/** What the commands say of files that other programs leave beside samples. */
import fs from "node:fs"
import path from "node:path"
import {CliLab, createCliLab, run} from "./cli-lab"

let lab: CliLab
beforeEach(() => lab = createCliLab())
afterEach(() => lab.cleanUp())

const FILES = {'kick.wav': 'kick', 'kick.wav.asd': 'warp', '.DS_Store': 'finder', 'PAResources/a.png': 'art'}
const SKIPPED = 'Skipped 2 files that other programs left (such as .asd)'
const MENTIONED = /other programs/

const inOld = (files: Record<string, string>): string => {
    Object.entries(files).forEach(([name, content]) => void lab.write(path.join('old', name), content))
    return path.join(lab.root, 'old')
}
const timesIn = (out: string, line: string): number => out.split(line).length - 1

test('init tells how many it skipped, in one line, or as a number with --json', async () => {
    Object.entries(FILES).forEach(([name, content]) => void lab.write(path.join('Samples', name), content))
    const out = await lab.ok('init', lab.folder, '--accept-double-space')
    expect([timesIn(out, SKIPPED), out.includes('Samples: 1')]).toEqual([1, true])
    const other = path.join(lab.root, 'Other')
    fs.mkdirSync(other)
    lab.write('Other/a.wav.asd', 'warp')
    const env = {...lab.env, SAMPLE_LIBRARY_CONFIG: path.join(lab.root, 'other.json')}
    expect(JSON.parse((await run(['init', other, '--accept-double-space', '--json'], env)).out)).toMatchObject({samples: 0, metadataFiles: 1})
})

test('add and record tell it, also with --dry-run and --json; status and check do not', async () => {
    await lab.init({'sub.wav': 'sub'})
    const old = inOld(FILES)
    expect(timesIn(await lab.ok('add', old, '--dry-run'), SKIPPED)).toBe(1)
    expect(timesIn(await lab.ok('add', old), SKIPPED)).toBe(1)
    lab.write('Samples/hat.wav', 'hat')
    lab.write('Samples/hat.wav.asd', 'warp')
    expect(await lab.ok('record', '--dry-run')).toContain('Skipped 1 file that other programs left (such as .asd)')
    for (const command of ['status', 'check']) {
        expect(await lab.ok(command)).not.toMatch(MENTIONED)
        expect(await lab.ok(command, '--json')).not.toMatch(/metadataFiles|hat\.wav\.asd/)
    }
    expect(JSON.parse(await lab.ok('record', '--json'))).toMatchObject({affected: 1, metadataFiles: 1})
    fs.rmSync(path.join(lab.folder, 'hat.wav.asd'))
    lab.write('Samples/more.wav', 'more')
    expect(await lab.ok('record')).not.toMatch(MENTIONED)
})

test('the closing statement of import gives their number, though all is held; without any it says nothing of them', async () => {
    await lab.init({'kick.wav': 'kick'})
    const old = inOld(FILES)
    for (const more of [['--dry-run'], []]) {
        const {code, out} = await lab.cli('import', old, ...more)
        expect(code).toBe(0)
        const closing = out.split('\n').slice(out.split('\n').findIndex(line => line.startsWith('Skipped')))
        expect(closing[0]).toBe(`${SKIPPED}. They were not taken in, and stay in ${old}.`)
        expect(closing[1]).toBe(`The audio of every other file in ${old} is in this machine's library.`)
        expect(out).not.toContain('The audio of every file')
    }
    expect(JSON.parse(await lab.ok('import', old, '--json'))).toMatchObject({metadataFiles: 2, comparison: {allHeld: true, metadataFiles: 2}})
    fs.rmSync(path.join(old, 'PAResources'), {recursive: true})
    fs.rmSync(path.join(old, 'kick.wav.asd'))
    const out = await lab.ok('import', old)
    expect(out).toContain(`The audio of every file in ${old} is in this machine's library.`)
    expect(out).not.toMatch(MENTIONED)
})

test('an older copy with nothing but such files is told as that, and is not all held', async () => {
    await lab.init({'kick.wav': 'kick'})
    const old = inOld({'kick.wav.asd': 'warp'})
    const {code, out} = await lab.cli('import', old)
    expect([code, out]).toEqual([4, expect.stringContaining(`There are no other files in ${old}`)])
    expect(out).toContain('Skipped 1 file that other programs left')
    expect(out).not.toMatch(/The audio of every/)
})

test('naming one is refused with exit 1, and says why', async () => {
    await lab.init({'kick.wav': 'kick', 'kick.wav.asd': 'warp'})
    const inFolder = (name: string): string => path.join(lab.folder, name)
    for (const argv of [['add', lab.write('loose.wav.asd', 'x')], ['mv', inFolder('kick.wav'), inFolder('k.asd')], ['record', inFolder('kick.wav.asd')]]) {
        const {code, err} = await lab.cli(...argv)
        expect({argv, code, err}).toEqual({argv, code: 1, err: expect.stringMatching(/\.asd.*other programs leave/s)})
    }
})
