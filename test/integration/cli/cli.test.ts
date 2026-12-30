import fs from "node:fs"
import path from "node:path"
import {depsWith, stoppingAt, takingSpace} from "../manager/library-lab"
import {CliLab, createCliLab, run} from "./cli-lab"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'pad.wav': 'pad'}

let lab: CliLab
beforeEach(() => {
    lab = createCliLab()
})
afterEach(() => lab.cleanUp())

const many = (count: number): Record<string, string> => Object.fromEntries(
    Array.from({length: count}, (_, i) => [`Many/${String(i).padStart(3, '0')}.wav`, `sound ${i}`]))

async function latest(): Promise<string> {
    return JSON.parse(await lab.ok('log', '--json', '--limit', '1'))[0].id
}

test('a full session', async () => {
    await lab.init(FILES)
    const original = lab.snapshot()
    await lab.ok('mv', 'Drums', 'Kits/Drums')
    expect(Object.keys(lab.snapshot())).toContain('Kits/Drums/kick.wav')
    const change = await latest()
    await lab.ok('undo', change)
    expect(lab.snapshot()).toEqual(original)
    await lab.ok('redo', change.slice(0, 7))
    expect(await lab.ok('ls')).toBe('Kits/Drums/kick.wav\nKits/Drums/snare.wav\npad.wav')
    expect(await lab.ok('find', 'SNARE')).toBe('Kits/Drums/snare.wav')
    lab.write('new/clap.wav', 'clap')
    await lab.ok('add', 'new/clap.wav', '--into', 'Kits')
    await lab.ok('rm', 'pad.wav')
    expect(Object.keys(lab.snapshot())).toEqual(['Kits/Drums/kick.wav', 'Kits/Drums/snare.wav', 'Kits/clap.wav'])
    lab.write('Samples/pad2.wav', 'another pad')
    expect(await lab.ok('record')).toContain('1 sample')
    const shown = await lab.ok('show', await latest())
    expect(shown).toContain('add pad2.wav')
    expect(await lab.ok('log', 'pad.wav')).toContain('Delete pad.wav')
    const restored = path.join(lab.root, 'then')
    await lab.ok('restore', '--at', change, '--to', 'then')
    expect(fs.readdirSync(restored).sort()).toEqual(['Kits', 'pad.wav'])
    expect(await lab.ok('check')).toContain('Everything is in order')
    expect(await lab.ok('status')).toContain('Nothing unrecorded')
})

test('init says which files it left out because their names are too long', async () => {
    const name = `${'\u00e9'.repeat(100)}.wav`
    lab.write(path.join('Samples', name), 'x')
    lab.write('Samples/pad.wav', 'pad')
    const out = (await lab.ok('init', lab.folder, '--accept-double-space')).normalize('NFC')
    expect(out).toContain('Samples: 1')
    expect(out).toContain('not in the library, as their names are too long')
    expect(out).toContain(`  ${name}`)
    expect((await lab.ok('status')).normalize('NFC')).toContain(name)
})

test('rm of 101 samples without a terminal needs --yes', async () => {
    await lab.init(many(101))
    const before = lab.snapshot()
    const head = await latest()
    const refused = await lab.cli('rm', 'Many')
    expect(refused.code).toBe(3)
    expect(refused.out).toContain('and 81 more')
    expect(refused.out.split('\n').filter(line => line.includes('.wav'))).toHaveLength(20)
    expect(refused.err).toContain('--yes')
    const json = await lab.cli('rm', 'Many', '--json')
    expect(json.code).toBe(3)
    expect(JSON.parse(json.out).error).toMatchObject({code: 'NEEDS_CONFIRMATION'})
    expect(JSON.parse(json.out).error.details).toHaveLength(101)

    const declined = await run(['rm', 'Many'], lab.env, {answer: false})
    expect(declined.code).toBe(3)
    expect(declined.questions).toEqual(['This affects 101 samples. Continue?'])
    const asked = await run(['rm', 'Many', '--json'], lab.env, {answer: true})
    expect(asked).toMatchObject({code: 3, questions: []})
    expect(lab.snapshot()).toEqual(before)
    expect(await latest()).toBe(head)

    expect((await run(['rm', 'Many'], lab.env, {answer: true})).code).toBe(0)
    expect(lab.snapshot()).toEqual({})
    const undone = await lab.cli('undo', await latest(), '--yes')
    expect(undone.code).toBe(0)
    expect(lab.snapshot()).toEqual(before)
})

test('--dry-run lists the effect and changes nothing', async () => {
    await lab.init(FILES)
    const before = lab.snapshot()
    const head = await latest()
    const printed = await lab.ok('mv', 'Drums', 'Kits', '--dry-run')
    expect(printed).toContain('move Drums/kick.wav -> Kits/kick.wav')
    expect(printed).toContain('nothing was changed')
    const plan = JSON.parse(await lab.ok('rm', 'Drums', '--dry-run', '--json'))
    expect(plan.deltas).toHaveLength(2)
    lab.write('Samples/new.wav', 'new')
    expect(await lab.ok('record', '--dry-run')).toContain('add new.wav')
    expect(await latest()).toBe(head)
    expect(lab.snapshot()).toEqual({...before, 'new.wav': 'new'})
})

test('--dry-run is refused where there is nothing to preview', async () => {
    expect((await lab.cli('init', lab.folder, '--dry-run', '--accept-double-space')).code).toBe(2)
    expect(fs.existsSync(`${lab.folder}.library-data`)).toBe(false)
    await lab.init(FILES)
    expect((await lab.cli('restore', '--at', await latest(), '--to', 'then', '--dry-run')).code).toBe(2)
    expect(fs.existsSync(path.join(lab.root, 'then'))).toBe(false)
})

test('an unknown command exits 2; a missing library exits 1 and names the init command', async () => {
    const unknown = await lab.cli('synchronize')
    expect(unknown.code).toBe(2)
    expect(unknown.err).toContain('synchronize')
    const none = await lab.cli('ls')
    expect(none.code).toBe(1)
    expect(none.err).toContain('sample-library init <folder>')
    const json = await lab.cli('status', '--json')
    expect(JSON.parse(json.out).error).toMatchObject({code: 'NO_LIBRARY', details: []})
})

test('init refuses a second library, names the config variable and writes the config last', async () => {
    fs.mkdirSync(path.join(lab.root, 'Linked'))
    fs.symlinkSync(lab.folder, path.join(lab.root, 'Linked', 'link'))
    const failed = await lab.cli('init', 'Linked', '--accept-double-space')
    expect(failed.code).toBe(1)
    expect(fs.existsSync(lab.config)).toBe(false)

    await lab.init(FILES)
    expect(JSON.parse(fs.readFileSync(lab.config, 'utf8'))).toEqual({version: 1, folder: lab.folder})
    const other = path.join(lab.root, 'Other')
    lab.write('Other/a.wav', 'a')
    const second = await lab.cli('init', other, '--accept-double-space')
    expect(second.code).toBe(1)
    expect(second.err).toContain('SAMPLE_LIBRARY_CONFIG')
    expect(fs.existsSync(`${other}.library-data`)).toBe(false)

    fs.rmSync(`${lab.folder}.library-data`, {recursive: true, force: true})
    await lab.ok('init', other, '--accept-double-space')
    expect(JSON.parse(fs.readFileSync(lab.config, 'utf8')).folder).toBe(other)
})

test('init on a disk that cannot share space explains and names the option', async () => {
    lab.write('Samples/a.wav', 'a')
    const refused = await run(['init', 'Samples'], lab.env, {deps: depsWith({freeBytes: takingSpace()})})
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('twice')
    expect(refused.err).toContain('--accept-double-space')
    expect(fs.existsSync(lab.config)).toBe(false)
})

test('a path under the library folder may be given absolutely or relative to it', async () => {
    await lab.init(FILES)
    expect(await lab.ok('ls', path.join(lab.folder, 'Drums'))).toBe('Drums/kick.wav\nDrums/snare.wav')
    expect(await lab.ok('ls', 'Drums/')).toBe('Drums/kick.wav\nDrums/snare.wav')
    expect((await run(['ls', 'kick.wav'], lab.env, {cwd: path.join(lab.folder, 'Drums')})).out).toBe('Drums/kick.wav')
    expect((await run(['ls', '..'], lab.env, {cwd: path.join(lab.folder, 'Drums')})).out.split('\n')).toHaveLength(3)
    fs.symlinkSync(path.join(lab.folder, 'Drums'), path.join(lab.root, 'shortcut'))
    expect(await lab.ok('ls', path.join(lab.root, 'shortcut', 'kick.wav'))).toBe('Drums/kick.wav')

    const outside = await lab.cli('ls', path.join(lab.root, 'elsewhere'))
    expect(outside.code).toBe(2)
    expect(outside.err).toContain('not inside the library')
    expect((await lab.cli('rm', '../config.json')).code).toBe(2)
    expect((await lab.cli('rm', lab.folder)).code).toBe(2)

    await lab.ok('mv', path.join(lab.folder, 'pad.wav'), 'Pads/Pad.wav')
    const renamed = await run(['mv', 'Pad.wav', 'pad.wav'], lab.env, {cwd: path.join(lab.folder, 'Pads')})
    expect(renamed.code).toBe(0)
    expect(await lab.ok('ls', 'Pads')).toBe('Pads/pad.wav')
    fs.rmSync(path.join(lab.folder, 'Drums', 'kick.wav'))
    await lab.ok('rm', 'Drums/kick.wav')
    expect((await lab.cli('ls', 'Drums/kick.wav')).code).toBe(1)
})

test('mv onto a folder suggests the path that was probably meant', async () => {
    await lab.init(FILES)
    for (const [from, to, meant] of [['pad.wav', 'Drums', 'Drums/pad.wav'], ['Drums/kick.wav', '.', 'kick.wav']]) {
        const refused = await lab.cli('mv', from, to)
        expect(refused.code).toBe(1)
        expect(refused.err).toContain(`sample-library mv`)
        expect(refused.err).toContain(meant)
    }
    lab.write('Samples/Loose/pad.wav', 'x')
    expect((await lab.cli('mv', 'pad.wav', 'Loose')).code).toBe(1)
    await lab.ok('mv', 'Drums', 'drums')
    expect(await lab.ok('ls', 'drums')).toContain('drums/kick.wav')
})

test('kept and skipped files are listed, with exit 4', async () => {
    await lab.init(FILES)
    fs.writeFileSync(path.join(lab.folder, 'half.wav'), 'still being written')
    const skipped = await lab.cli('record')
    expect(skipped.code).toBe(4)
    expect(skipped.out).toContain('half.wav')
    expect(skipped.out).toContain('still be being written')

    fs.rmSync(path.join(lab.folder, 'half.wav'))
    fs.rmSync(path.join(lab.folder, 'Drums', 'snare.wav'))
    fs.symlinkSync(lab.config, path.join(lab.folder, 'Drums', 'snare.wav'))
    const kept = await lab.cli('mv', 'pad.wav', 'Pads/pad.wav', '--json')
    expect(kept.code).toBe(4)
    expect(JSON.parse(kept.out)).toMatchObject({affected: 1, kept: ['Drums/snare.wav'], skipped: [], missing: []})
    const told = await lab.cli('mv', 'Pads/pad.wav', 'pad.wav')
    expect(told.code).toBe(4)
    expect(told.out).toContain('Drums/snare.wav')

    const status = await lab.ok('status')
    expect(status).toContain('Cannot be stored')
    expect(status).toContain('Drums/snare.wav')
})

test('record shows where the copy of an edit of an older version comes from', async () => {
    await lab.init(FILES)
    lab.write('Samples/pad.wav', 'second pad')
    await lab.ok('record')
    const edit = await latest()
    lab.write('Samples/pad.wav', 'third pad')
    const undone = await lab.cli('undo', edit)
    expect(undone.code).toBe(4)
    expect(undone.out).toContain('pad.wav')
    expect(await lab.ok('record', '--dry-run')).toContain('add pad (edited copy).wav (from pad.wav)')
})

test('status says what each group means and what to do', async () => {
    await lab.init(FILES)
    lab.write('Samples/Drums/kick.wav', 'louder kick')
    lab.write('Samples/idea.wav', 'idea')
    fs.rmSync(path.join(lab.folder, 'pad.wav'))
    const status = await lab.ok('status')
    expect(status).toContain('Edited but not recorded')
    expect(status).toContain('New files, not yet in the library')
    expect(status).toContain('Missing from the folder')
    expect(status).toContain('sample-library record')
    expect(JSON.parse(await lab.ok('status', '--json')).scan.unknown).toEqual(['idea.wav'])
})

test('a change that is recorded but not carried out exits 4 with its ID', async () => {
    await lab.init({'a.wav': 'one', 'b.wav': 'two'})
    const deps = depsWith(stoppingAt('committed'))
    const told = await run(['rm', 'a.wav'], lab.env, {deps})
    const {code, out} = await run(['rm', 'b.wav', '--json'], lab.env, {deps})
    const [last, first] = JSON.parse(await lab.ok('log', '--json'))
    expect(told.code).toBe(4)
    expect(told.err).toContain(`Change ${first.id.slice(0, 10)} is recorded`)
    expect(told.err).toContain('stop')
    expect(code).toBe(4)
    expect(JSON.parse(out)).toMatchObject({error: {code: 'RECORDED_NOT_APPLIED', change: last.id, details: ['stop']}})
})

test('status and check tell of a waiting sample and of the last copy of a deleted one', async () => {
    await lab.init(FILES)
    const deps = depsWith({onStep: step => step === 'committed' && lab.write('Samples/new.wav', 'mine')})
    expect((await run(['mv', 'pad.wav', 'new.wav'], lab.env, {deps})).code).toBe(4)
    const checked = await lab.cli('check')
    expect(checked.code).toBe(0)
    expect(checked.out).not.toContain('Everything is in order')
    expect(checked.out).toContain('Not up to date in the folder')
    expect(checked.out).toContain('new.wav')

    fs.rmSync(path.join(`${lab.folder}.library-data`, 'store'), {recursive: true})
    await lab.cli('rm', 'Drums/kick.wav')
    for (const command of ['status', 'check']) {
        expect((await lab.cli(command)).out).toContain('Deleted from the library, or not held on this machine, but the stored audio is lost')
    }
})

test('check that is not ok exits 1', async () => {
    await lab.init(FILES)
    fs.rmSync(path.join(`${lab.folder}.library-data`, 'store'), {recursive: true, force: true})
    const checked = await lab.cli('check')
    expect(checked.code).toBe(1)
    expect(checked.out).toContain('pad.wav')
    const json = await lab.cli('check', '--json')
    expect(json.code).toBe(1)
    expect(JSON.parse(json.out).ok).toBe(false)
})

test('--json prints one JSON value and nothing else', async () => {
    const one = async (...argv: string[]): Promise<unknown> => {
        const ran = await lab.cli(...argv, '--json')
        const expected = ['init', 'check'].includes(argv[0]) ? expect.stringContaining('long time') : ''
        expect([argv, ran.err, ran.out.includes('\n')]).toEqual([argv, expected, false])
        return JSON.parse(ran.out)
    }
    lab.write('Samples/pad.wav', 'pad')
    expect(await one('init', lab.folder, '--accept-double-space')).toMatchObject({folder: lab.folder, samples: 1})
    lab.write('outside/clap.wav', 'clap')
    expect(await one('add', 'outside/clap.wav')).toMatchObject({affected: 1, skipped: [], kept: [], missing: []})
    await one('mv', 'clap.wav', 'Claps/clap.wav')
    const [{id}] = JSON.parse(await lab.ok('log', '--json'))
    await one('undo', id)
    await one('redo', id)
    await one('rm', 'pad.wav')
    lab.write('Samples/new.wav', 'new')
    await one('record')
    expect(await one('status')).toMatchObject({samples: 2})
    expect(await one('ls')).toHaveLength(2)
    expect(await one('find', 'nothing')).toEqual([])
    expect(await one('show', id)).toMatchObject({change: {id}})
    expect(await one('restore', '--at', id, '--to', 'then')).toMatchObject({written: 2})
    expect(await one('check')).toMatchObject({ok: true})
    expect(await one('help')).toHaveProperty('help')
    expect(await one('rm', 'absent')).toMatchObject({error: {code: 'NOT_FOUND', details: ['absent']}})
})
