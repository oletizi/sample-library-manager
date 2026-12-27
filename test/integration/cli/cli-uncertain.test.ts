/** Edits that were matched with a sample by place only: what status says, that it works, and that record asks. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {carryOut, createLibraryLab, LibraryLab, listed, hashes} from "../manager/library-lab"
import {createTwin, edit, pull, stateOf} from "../manager/twin-lab"
import {Ran, run, RunOptions} from "./cli-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 'pad.wav': 'pad'}
const NEW = "Drums/it's new.wav"

let ours: LibraryLab
let theirs: LibraryLab

/** A sample of the other machine waits where the owner has a file, and nothing tells any more whose that is. */
beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
    ours.write(NEW, 'a file of the owner')
    await carryOut(await theirs.open(),
        {kind: 'add', sources: [theirs.writeOutside(path.basename(NEW), 'theirs')], into: 'Drums'})
    await pull(ours, theirs)
    fs.rmSync(stateOf(ours))
})
afterEach(() => {
    ours.cleanUp()
    theirs.cleanUp()
})

function cli(options: RunOptions, ...argv: string[]): Promise<Ran> {
    const config = path.join(ours.root, 'config.json')
    fs.writeFileSync(config, JSON.stringify({version: 1, folder: ours.folder}))
    return run(argv, {SAMPLE_LIBRARY_CONFIG: config, HOME: ours.root}, options)
}

/** The commands that follow a label in what status printed, with a name of the owner's own in them. */
function commandsAfter(out: string, label: string): string[] {
    const lines = out.split('\n')
    const at = lines.findIndex(line => line.includes(label))
    const commands: string[] = []
    for (const line of lines.slice(at + 1)) {
        const [, command] = /^ {8}(.*)$/.exec(line) ?? []
        if (command === undefined) {
            break
        }
        commands.push(command.replace('<new name>', 'my own.wav'))
    }
    return commands
}

/** Types a command in a shell, in which sample-library is the command line under test. */
async function type(command: string, options: RunOptions): Promise<void> {
    const ours = /^sample-library (.*)$/.exec(command)
    if (!ours) {
        execFileSync('sh', ['-c', command], {cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe']})
        return
    }
    const words = execFileSync('sh', ['-c', `printf '%s\\0' ${ours[1]}`], {encoding: 'utf8'}).split('\0').slice(0, -1)
    const {code, err} = await cli(options, ...words)
    expect({command, code, err}).toEqual({command, code: 0, err: ''})
}

it('status tells of it apart from other edits, once', async () => {
    ours.write('pad.wav', 'pad 2')
    await (await ours.open()).finishPending()
    ours.write('Drums/kick.wav', 'kick 2')
    const {code, out} = await cli({}, 'status')
    expect(code).toBe(0)
    const [edited, uncertain] = [out.indexOf('Edited but not recorded;'), out.indexOf('only by its place')]
    expect(edited).toBeGreaterThan(0)
    expect(uncertain).toBeGreaterThan(edited)
    expect(out.slice(edited, uncertain)).toContain('  Drums/kick.wav')
    expect(out.slice(edited, uncertain)).not.toContain('pad.wav')
    expect(out.slice(uncertain)).toContain('  pad.wav')
    expect(out.slice(uncertain)).toContain(`  ${NEW}`)
    const {out: json} = await cli({}, 'status', '--json')
    expect(JSON.parse(json).scan.edited).toEqual(expect.arrayContaining(
        [{path: NEW, base: expect.objectContaining({uncertain: true})}]))
})

describe.each(['root', 'folder'] as const)('typed in the %s', where => {
    const options = (): RunOptions => ({answer: true, cwd: ours[where]})

    it.each([false, true])('what status says for a file that is no edit works (state saved before: %s)', async isSaved => {
        if (isSaved) {
            await (await ours.open()).finishPending()
        }
        const commands = commandsAfter((await cli(options(), 'status')).out, 'If it is not')
        expect(commands).toHaveLength(2)
        for (const command of commands) {
            await type(command, options())
        }
        const all = {...FILES, [NEW]: 'theirs', 'Drums/my own.wav': 'a file of the owner'}
        expect(ours.snapshot()).toEqual(all)
        expect(await listed(await ours.open())).toEqual(hashes(all))
        expect((await cli({}, 'status')).out).toContain('Nothing unrecorded.')
    })

    it('what status says for a file that is one works', async () => {
        const commands = commandsAfter((await cli(options(), 'status')).out, 'If it is an edit')
        expect(commands).toHaveLength(1)
        await type(commands[0], options())
        expect(await listed(await ours.open())).toEqual(hashes({...FILES, [NEW]: 'a file of the owner'}))
    })
})

describe('what status says that record does with an edit', () => {
    const KICK = 'Drums/kick.wav'
    const COPY = 'Drums/kick (edited copy).wav'
    let lab: LibraryLab
    let twin: LibraryLab

    beforeEach(async () => {
        [lab, twin] = [ours, theirs]
        // Without the sample that waits.
        ours = createLibraryLab()
        await ours.init(FILES)
        theirs = createTwin(ours)
    })
    afterEach(() => [lab, twin].forEach(each => each.cleanUp()))

    it.each([
        ['a sample with one version gets the audio', async () => undefined, {...FILES, [KICK]: 'mine'}],
        ['beside a sample with two versions it is kept', async () => edit(ours, KICK, 'kick 2'),
            {...FILES, [KICK]: 'kick 2', [COPY]: 'mine'}],
        ['for a deleted sample it becomes a new one', async () => {
            await carryOut(await theirs.open(), {kind: 'delete', path: KICK})
            ours.write(KICK, 'mine')
            await pull(ours, theirs)
        }, {...FILES, [KICK]: 'mine'}],
    ])('%s', async (_, happen, files) => {
        await happen()
        ours.write(KICK, 'mine')
        fs.rmSync(stateOf(ours))
        const {out} = await cli({}, 'status')
        expect(out).toContain('either that sample gets this audio, or the file is kept beside it as an "(edited copy)"')
        expect(out).toContain('If the sample was deleted, the file becomes a new sample')
        const ids = (await (await ours.open()).list()).map(({id}) => id)
        const commands = commandsAfter(out, 'If it is an edit')
        expect(commands).toHaveLength(1)
        await type(commands[0], {answer: true, cwd: ours.root})
        expect(ours.snapshot()).toEqual(files)
        const after = await (await ours.open()).list()
        expect(await listed(await ours.open())).toEqual(hashes(files))
        // A new sample has an ID of its own.
        expect(after.filter(({id}) => !ids.includes(id)).map(record => record.path))
            .toEqual(Object.keys(files).filter(name => name === COPY || (name === KICK && ids.length === 1)))
    })

    it('the commands name the file as it is on the disk', async () => {
        fs.renameSync(path.join(ours.folder, KICK), path.join(ours.folder, 'Drums/KICK.wav'))
        ours.write('Drums/KICK.wav', 'mine')
        fs.rmSync(stateOf(ours))
        const {out} = await cli({}, 'status')
        expect(commandsAfter(out, 'If it is an edit')[0]).toContain('Drums/KICK.wav')
        for (const command of commandsAfter(out, 'If it is not')) {
            expect(command).not.toContain('kick.wav')
            await type(command, {answer: true, cwd: ours.root})
        }
        expect(ours.snapshot()).toEqual({...FILES, 'Drums/my own.wav': 'mine'})
    })

    it('says to rename a file first if no name can be typed as it is printed', async () => {
        const name = 'Drums/be\u0007ll.wav'
        await edit(ours, name, 'bell')
        ours.write(name, 'mine')
        fs.rmSync(stateOf(ours))
        const {out} = await cli({}, 'status')
        expect(out).toContain('only by its place')
        expect(out).toMatch(/rename the file first/i)
        expect(out).not.toContain('If it is an edit')
        expect(out).not.toContain('\u0007')
        // As soon as one can be typed, that one is the example.
        ours.write('pad.wav', 'mine too')
        expect(commandsAfter((await cli({}, 'status')).out, 'If it is an edit')[0]).toContain('pad.wav')
    })
})

describe('record', () => {
    const recorded = async (): Promise<unknown> => (await listed(await ours.open()))[NEW]

    it('asks, and says why', async () => {
        const before = await recorded()
        const {code, questions, out} = await cli({answer: false}, 'record')
        expect(code).toBe(3)
        expect(questions).toEqual([expect.stringContaining('only by its place')])
        expect(out).toContain(NEW)
        expect(await recorded()).toBe(before)
        expect((await cli({answer: true}, 'record')).code).toBe(0)
        expect(await recorded()).not.toBe(before)
    })

    it('without a terminal needs --yes', async () => {
        const {code, err} = await cli({}, 'record')
        expect([code, err]).toEqual([3, expect.stringContaining('--yes')])
        expect((await cli({}, 'record', '--yes')).code).toBe(0)
    })

    it('with --json never asks, and tells which', async () => {
        const {code, out, questions} = await cli({answer: true}, 'record', '--json')
        expect([code, questions]).toEqual([3, []])
        expect(JSON.parse(out).error).toMatchObject({code: 'NEEDS_CONFIRMATION', message: expect.stringContaining(NEW)})
        expect((await cli({}, 'record', '--json', '--yes')).code).toBe(0)
    })

    it('with --dry-run shows it, without asking or recording', async () => {
        const before = await recorded()
        const {code, out, questions} = await cli({answer: true}, 'record', '--dry-run')
        expect([code, questions]).toEqual([0, []])
        expect(out).toContain('only by its place')
        expect(await recorded()).toBe(before)
        expect(JSON.parse((await cli({}, 'record', '--dry-run', '--json')).out)).toMatchObject({uncertain: [NEW], needsConfirmation: true})
    })

    it('of other files does not ask', async () => {
        await (await ours.open()).finishPending()
        ours.write('pad.wav', 'pad 2')
        expect(await cli({answer: false}, 'record', 'pad.wav')).toMatchObject({code: 0, questions: []})
    })
})
