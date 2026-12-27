/** Conflicts on the command line: shown by status, settled by resolve, and told of by log and show. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {Operation} from "@/manager/types"
import {carryOut, createLibraryLab, LibraryLab} from "../manager/library-lab"
import {copyName, createTwin, edit, inHashOrder, journalOf, machineOf, pull} from "../manager/twin-lab"
import {Ran, run, RunOptions} from "./cli-lab"

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

const FILES = {
    'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Bass/low.wav': 'low', 'pad.wav': 'pad',
}
const KICK = 'Drums/kick.wav'
const [FIRST, SECOND] = inHashOrder('version one', 'version two')
const COPY = copyName(KICK, SECOND)
const COMMAND = 'sample-library'

let ours: LibraryLab
let theirs: LibraryLab

beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
})
afterEach(() => {
    ours.cleanUp()
    theirs.cleanUp()
})

function cliOf(lab: LibraryLab, options: RunOptions, ...argv: string[]): Promise<Ran> {
    const config = path.join(lab.root, 'config.json')
    fs.writeFileSync(config, JSON.stringify({version: 1, folder: lab.folder}))
    return run(argv, {SAMPLE_LIBRARY_CONFIG: config, HOME: lab.root}, options)
}
const cli = (...argv: string[]): Promise<Ran> => cliOf(ours, {}, ...argv)

async function okOn(lab: LibraryLab, ...argv: string[]): Promise<string> {
    const {code, out, err} = await cliOf(lab, {}, ...argv)
    expect([argv, code, err]).toEqual([argv, 0, ''])
    return out
}
const ok = (...argv: string[]): Promise<string> => okOn(ours, ...argv)

const move = (from: string, to: string): Operation => ({kind: 'move', from, to})
const doOn = async (lab: LibraryLab, operation: Operation): Promise<unknown> => carryOut(await lab.open(), operation)

async function exchange(): Promise<void> {
    await pull(ours, theirs)
    await pull(theirs, ours)
}

async function editKick(): Promise<void> {
    await edit(ours, KICK, FIRST)
    await edit(theirs, KICK, SECOND)
}

async function addNew(name: string, one: string, other: string): Promise<void> {
    await doOn(ours, {kind: 'add', sources: [ours.writeOutside(name, one)], into: ''})
    await doOn(theirs, {kind: 'add', sources: [theirs.writeOutside(name, other)], into: ''})
}

/** One conflict of each kind. */
async function makeAll(): Promise<void> {
    await editKick()
    await doOn(ours, move('Drums/snare.wav', 'Drums/a.wav'))
    await doOn(theirs, move('Drums/snare.wav', 'Drums/b.wav'))
    await addNew('new.wav', 'of us', 'of them')
    await addNew('same.wav', 'alike', 'alike')
    await doOn(ours, {kind: 'delete', path: 'Bass/sub.wav'})
    await edit(theirs, 'Bass/sub.wav', 'sub 2')
    await exchange()
}

/** The sample that had to take another name than new.wav. */
const renamed = (): string => Object.keys(ours.snapshot()).find(name => name.startsWith('new (conflict ')) ?? ''

async function conflictsIn(lab: LibraryLab): Promise<readonly unknown[]> {
    return JSON.parse(await okOn(lab, 'status', '--json')).conflicts
}

const headOf = (lab: LibraryLab): string =>
    execFileSync('git', [`--git-dir=${journalOf(lab)}`, 'rev-parse', 'refs/heads/main'], {encoding: 'utf8'}).trim()

it('status lists each conflict with what was done and what to do about it', async () => {
    expect(await ok('status')).not.toContain('onflict')
    await makeAll()
    const lines = (await ok('status')).split('\n')
    const expected: Record<string, readonly string[]> = {
        [`${KICK}: edited on more than one machine; the other version is ${COPY}`]:
            [`${COMMAND} resolve ${KICK}`, `${COMMAND} rm ${KICK}`, `${COMMAND} mv '${COPY}' ${KICK}`],
        'Drums/a.wav: moved to more than one place; the other is Drums/b.wav':
            [`${COMMAND} resolve Drums/a.wav`, `${COMMAND} mv Drums/a.wav Drums/b.wav`],
        [`${renamed()}: renamed, because the name new.wav was taken by another sample`]:
            [`${COMMAND} resolve '${renamed()}'`],
        'same.wav: the same audio came to this name from more than one machine, and is kept once':
            [`${COMMAND} resolve same.wav`],
        'Bass/sub.wav: edited, or settled with resolve, on one machine and deleted on another, so it was kept':
            [`${COMMAND} resolve Bass/sub.wav`, `${COMMAND} rm Bass/sub.wav`],
    }
    for (const [line, commands] of Object.entries(expected)) {
        expect(lines).toContain(`  ${line}`)
        commands.forEach(command => expect(lines.some(other => other.includes(command))).toBe(true))
    }
    expect(lines.join('\n')).not.toMatch(/\b(head|ref|delta)s?\b/i)
    expect(await conflictsIn(ours)).toHaveLength(5)
    expect(await conflictsIn(theirs)).toEqual(await conflictsIn(ours))
})

it('status names the commands as they are to be typed in the current folder, and none with a name that cannot be shown', async () => {
    await doOn(ours, move('pad.wav', 'Bass/-a.wav'))
    await doOn(theirs, move('pad.wav', 'Bass/-b.wav'))
    await exchange()
    const inBass = await cliOf(ours, {cwd: path.join(ours.folder, 'Bass')}, 'status')
    expect(inBass.out).toContain(`${COMMAND} mv ./-a.wav ./-b.wav`)
    expect(inBass.out).toContain(`${COMMAND} resolve .. (`)
    const inDrums = {cwd: path.join(ours.folder, 'Drums')}
    expect((await cliOf(ours, inDrums, 'status')).out).toContain(`${COMMAND} resolve ../Bass/-a.wav`)
    expect((await cliOf(ours, inDrums, 'resolve', '../Bass/-a.wav')).code).toBe(0)

    await addNew('bell\u0007\u001b[2J.wav', 'one', 'two')
    await exchange()
    const {out} = await cli('status')
    expect(out).toContain('bell??[2J.wav')
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
    expect(out).not.toContain(`${COMMAND} resolve 'bell`)
    for (const argv of [['resolve', '.', '--dry-run'], ['resolve', '.'], ['log']]) {
        const {out: printed} = await cli(...argv)
        expect(printed).toContain('bell??[2J.wav')
        expect(printed).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
    }
})

it('resolve accepts what is shown: the files stay, and status lists no conflict', async () => {
    await editKick()
    await exchange()
    const files = ours.snapshot()
    const listed = await ok('ls')
    const printed = await ok('resolve', KICK)
    expect(printed).toContain(`${KICK}: edited on more than one machine; the other version is ${COPY}`)
    expect(printed).toMatch(/Done: change [0-9a-f]{10}, 1 conflict settled\./)
    expect(ours.snapshot()).toEqual(files)
    expect(await ok('ls')).toBe(listed)
    expect(await conflictsIn(ours)).toEqual([])
    expect(await ok('status')).not.toContain('Conflicts')
})

it('resolve on a path without conflicts exits 1 and says so', async () => {
    await editKick()
    await exchange()
    const head = headOf(ours)
    const quiet = await cli('resolve', 'Bass')
    expect([quiet.code, quiet.err]).toEqual([1, 'There is no conflict at "Bass"'])
    const absent = await cli('resolve', 'nowhere')
    expect([absent.code, absent.err]).toEqual([1, 'No sample at "nowhere"'])
    expect(headOf(ours)).toBe(head)
    await ok('resolve', KICK)
    expect((await cli('resolve', ours.folder)).err).toBe('There are no conflicts in the library')
    expect((await cli('resolve')).code).toBe(2)
})

it('choosing the other version is rm and mv, after which nothing is left to resolve', async () => {
    await editKick()
    await exchange()
    await ok('rm', KICK)
    await ok('mv', COPY, KICK)
    expect(ours.snapshot()).toEqual({...FILES, [KICK]: SECOND})
    expect(await conflictsIn(ours)).toEqual([])
    expect((await cli('resolve', KICK)).code).toBe(1)
})

it('undo of a resolve is refused with a reason', async () => {
    await editKick()
    await exchange()
    const {change} = JSON.parse(await ok('resolve', KICK, '--json'))
    const refused = await cli('undo', change)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('the conflict cannot be reopened')
    expect(JSON.parse((await cli('undo', change, '--json')).out).error.code).toBe('NOTHING_TO_DO')
    expect(headOf(ours)).toBe(change)
})

it('resolve lists every conflict it settles, also one outside the path that shares a name', async () => {
    // Here a file is named Kit, and there a folder, in which a sample was edited twice.
    await editKick()
    await doOn(ours, move('pad.wav', 'Kit'))
    await doOn(theirs, move('Drums', 'Kit'))
    await exchange()
    const file = Object.keys(ours.snapshot()).find(name => name.startsWith('Kit (conflict ')) ?? ''
    const copy = copyName('Kit/kick.wav', SECOND)
    const wanted = [
        `${file}: renamed, because the name Kit was taken by a folder`,
        `Kit/kick.wav: edited on more than one machine; the other version is ${copy}`,
    ]
    const dry = await ok('resolve', 'Kit/kick.wav', '--dry-run')
    expect(dry.split('\n')).toEqual([...wanted.map(line => `  ${line}`).sort(), expect.stringContaining('settled: 2')])
    const {settles} = JSON.parse(await ok('resolve', 'Kit/kick.wav', '--dry-run', '--json'))
    expect(settles).toEqual(await conflictsIn(ours))
    await ok('resolve', 'Kit/kick.wav', '--yes')
    expect(await conflictsIn(ours)).toEqual([])
})

it('resolve asks first when it settles more than one conflict, and changes nothing if the answer is no', async () => {
    await makeAll()
    const head = headOf(ours)
    const refused = await cliOf(ours, {answer: false}, 'resolve', '.')
    expect(refused.code).toBe(3)
    expect(refused.questions).toEqual([expect.stringMatching(/\b5 conflicts\b.*cannot be undone.*\?$/)])
    expect(refused.questions[0]).not.toContain('sample')
    expect(refused.out.split('\n').filter(line => line !== '')).toHaveLength(5)
    expect(headOf(ours)).toBe(head)
    expect(await conflictsIn(ours)).toHaveLength(5)

    const single = await cliOf(ours, {answer: false}, 'resolve', 'same.wav')
    expect([single.code, single.questions]).toEqual([0, []])
    const accepted = await cliOf(ours, {answer: true}, 'resolve', '.')
    expect([accepted.code, accepted.questions.length]).toEqual([0, 1])
    expect(await conflictsIn(ours)).toEqual([])
})

it('resolve of several conflicts without a terminal needs --yes', async () => {
    await makeAll()
    const head = headOf(ours)
    const refused = await cli('resolve', '.')
    expect(refused.code).toBe(3)
    expect(refused.err).toContain('5 conflicts')
    expect(refused.err).toContain('--yes')
    const asJson = await cliOf(ours, {answer: true}, 'resolve', '.', '--json')
    expect(asJson.code).toBe(3)
    expect(JSON.parse(asJson.out).error).toMatchObject({code: 'NEEDS_CONFIRMATION', details: {length: 5}})
    expect(headOf(ours)).toBe(head)
    expect(await ok('resolve', '.', '--yes')).toContain('5 conflicts settled')
})

it('lists all of many conflicts before it asks', async () => {
    const names = Array.from({length: 25}, (_, n) => `many/${n}.wav`)
    for (const [lab, content] of [[ours, 'x'], [theirs, 'y']] as const) {
        names.forEach((name, n) => lab.write(name, `${content}${n}`))
        await doOn(lab, {kind: 'record'})
    }
    await exchange()
    const {out} = await cli('resolve', 'many')
    expect(out.split('\n')).toHaveLength(25)
    expect((await ok('status')).split('\n').filter(line => line.includes(': renamed, because'))).toHaveLength(25)
    await ok('resolve', 'many', '--yes')
    const change = headOf(ours).slice(0, 10)
    const logged = await ok('log', '--limit', '1')
    expect(logged.split('\n')).toHaveLength(22)
    expect(logged).toContain(`and 5 more; see: ${COMMAND} show ${change}`)
    expect((await ok('show', change)).split('\n').filter(line => line.includes(': renamed, because'))).toHaveLength(25)
})

it('log and show tell which conflicts a resolve settled, also on another machine after a merge', async () => {
    await makeAll()
    const settled = await conflictsIn(ours)
    const {change, settles} = JSON.parse(await ok('resolve', '.', '--yes', '--json'))
    expect(settles).toEqual(settled)
    await pull(theirs, ours)
    for (const lab of [ours, theirs]) {
        const line = `${KICK}: edited on more than one machine; the other version is ${COPY}`
        const [first, ...others] = (await okOn(lab, 'log', '--limit', '1')).split('\n')
        expect(first).toMatch(/Settle 5 conflicts$/)
        expect(others).toHaveLength(5)
        expect(others.map(other => other.trim())).toContain(line)
        expect((await okOn(lab, 'show', change)).split('\n').map(other => other.trim())).toContain(line)
        expect(JSON.parse(await okOn(lab, 'log', '--json'))[0]).toMatchObject({id: change, kind: 'resolve', settled})
        expect(JSON.parse(await okOn(lab, 'show', change, '--json'))).toMatchObject({change: {settled}, deltas: []})
        expect(await conflictsIn(lab)).toEqual([])
    }
})

const SOUND = {kind: 'edited-twice', path: KICK, copies: [COPY]}

// What else counts as malformed is in the tests of change-meta.
it.each<[string, unknown]>([
    ['missing', undefined], ['empty', []], ['malformed', [SOUND, {...SOUND, copies: []}]],
])('refuses a resolve whose list of settled conflicts is missing or malformed: %s', async (_, settled) => {
    const git = (args: readonly string[], input?: string): string =>
        execFileSync('git', [`--git-dir=${journalOf(theirs)}`, ...args], {input, encoding: 'utf8'}).trim()
    const forge = (list: unknown): void => {
        const meta = {version: 1, kind: 'resolve', machine: 'x', summary: 'Settle', settled: list}
        git(['fast-import', '--quiet', '--done'], 'commit refs/heads/main\ncommitter x <x@machine.invalid> 0 +0000\n'
            + `data <<END\nSettle\n\n${JSON.stringify(meta)}\nEND\nfrom ${headOf(theirs)}\ndone\n`)
    }
    const start = headOf(theirs)
    forge([SOUND])
    expect(await okOn(theirs, 'log')).toContain('Settle')
    git(['update-ref', 'refs/heads/main', start])
    forge(settled)
    const refused = await cliOf(theirs, {}, 'log', '--json')
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.out).error.code).toBe('BAD_RECORD')
    await expect(pull(ours, theirs)).rejects.toMatchObject({code: 'JOURNAL_REFUSED'})
    expect(headOf(ours)).toBe(start)
})

it('log and show tell of a merge with the name of the other machine, not with its ID', async () => {
    await editKick()
    await exchange()
    for (const lab of [ours, theirs]) {
        const [{id, from}] = JSON.parse(await okOn(lab, 'log', '--json', '--limit', '1'))
        expect(from).toBe(machineOf(theirs))
        for (const out of [await okOn(lab, 'log'), await okOn(lab, 'show', id)]) {
            expect(out).toContain(`Merge the changes of another machine: laptop`)
            expect(out).not.toContain(from)
        }
    }
})

it('check lists the samples that the history shows otherwise than it records them', async () => {
    await editKick()
    await exchange()
    expect(JSON.parse((await cli('check', '--json')).out)).toMatchObject({ok: true, mismatched: []})
    const git = (args: readonly string[], input?: string): string =>
        execFileSync('git', [`--git-dir=${journalOf(ours)}`, ...args], {input, encoding: 'utf8'}).trim()
    const entries = git(['ls-tree', '-r', '--name-only', headOf(ours), '--', 'conflicts']).split('\n')
    const file = entries.find(name => git(['show', `${headOf(ours)}:${name}`]).includes('content ')) ?? ''
    const text = git(['show', `${headOf(ours)}:${file}`])
    // By hand: the first version is said to be another one than the record has.
    const altered = text.replace(/^(content [0-9a-f]+ )[0-9a-f]{64}/m, `$1${'0'.repeat(64)}`)
    const meta = {version: 1, kind: 'edit', machine: 'x', summary: 'By hand'}
    git(['fast-import', '--quiet', '--done'], 'commit refs/heads/main\ncommitter x <x@machine.invalid> 0 +0000\n'
        + `data <<END\nBy hand\n\n${JSON.stringify(meta)}\nEND\nfrom ${headOf(ours)}\n`
        + `M 100644 inline ${file}\ndata ${altered.length + 1}\n${altered}\n\ndone\n`)
    const {code, out} = await cli('check')
    expect(code).toBe(1)
    expect(out).toContain('Problems were found.')
    expect(out).toMatch(new RegExp(`not shown as the history says.*:\\n(  .*\\n)*  ${KICK}`))
})
