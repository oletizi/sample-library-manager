/** `hold` and `release` as they are typed, and what the other commands print of folders that are not held. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {saveArchived} from "@/manager/sync/archived"
import {savePeers} from "@/manager/sync/peers"
import {depsWith, stoppingAt} from "../manager/library-lab"
import {damage, forget, storedFile} from "../manager/import-lab"
import {hashOf} from "../manager/sample-folder"
import {CliLab, createCliLab, Ran, run} from "./cli-lab"
import {commandsAfter, wordsOf} from "./printed-commands"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const BASS = {'Bass/sub.wav': 'sub'}

let lab: CliLab
beforeEach(async () => {
    lab = createCliLab()
    await lab.init(FILES)
})
afterEach(() => lab.cleanUp())

/** Runs a command as a message prints it, from a folder that has nothing to do with the library. */
const type = (command: string): Promise<Ran> => run(wordsOf(command.replace(/^sample-library /, ''), 0), lab.env, {cwd: '/', answer: true})

/** The commands at the end of a message. */
const commandsIn = ({err}: Ran): string[] => (/: (sample-library .*)$/m.exec(err)?.[1] ?? '').split(', and then: ').filter(text => text !== '')

const lastChange = async (): Promise<string> => JSON.parse(await lab.ok('log', '--json'))[0].id

it('release and hold show what they do to the folder, and hold alone lists the rules', async () => {
    expect(await lab.ok('hold')).toBe('This machine holds the whole library.')
    const dry = await lab.ok('release', 'Drums', '--dry-run')
    expect(dry).toBe('  Release Drums (2 samples)\n  On this machine: 2 files leave the folder, and 0 samples begin to belong here\n'
        + 'Dry run: nothing was changed.')
    expect(lab.snapshot()).toEqual(FILES)

    const released = await lab.ok('release', 'Drums')
    expect(released).toMatch(/^ {2}Release Drums \(2 samples\)\n {2}On this machine: .*\nDone: change [0-9a-f]{10}, 2 samples\.$/)
    expect(lab.snapshot()).toEqual(BASS)
    await lab.ok('mv', 'Drums/kick.wav', 'Drums/Best/kick.wav')
    await lab.ok('hold', path.join(lab.folder, 'Drums/Best'))
    expect(await lab.ok('hold')).toBe(['What this machine holds:', '  everything else: held', '  Drums: not held', '  Drums/Best: held'].join('\n'))
    expect(JSON.parse(await lab.ok('hold', '--json'))).toEqual([{folder: 'Drums', held: false}, {folder: 'Drums/Best', held: true}])
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/Best/kick.wav': 'kick'})

    await lab.ok('hold', '--only', 'Bass')
    expect(await lab.ok('hold')).toBe(['What this machine holds:', '  everything else: not held', '  Bass: held'].join('\n'))
    await lab.ok('hold', lab.folder)
    expect(await lab.ok('hold')).toBe('This machine holds the whole library.')
    expect(await lab.ok('log')).toMatch(/Hold the whole library \(2 samples\)/)
})

it('folders are named from the folder that one is in', async () => {
    const inDrums = {cwd: path.join(lab.folder, 'Drums')}
    expect((await run(['release', '.'], lab.env, inDrums)).code).toBe(0)
    expect(JSON.parse(await lab.ok('hold', '--json'))).toEqual([{folder: 'Drums', held: false}])
})

it('ls, find and status tell what is not on this machine', async () => {
    expect(await lab.ok('status')).not.toContain('Not held')
    await lab.ok('release', 'Drums')
    expect(await lab.ok('ls')).toBe('Bass/sub.wav\nDrums/kick.wav (not on this machine)\nDrums/snare.wav (not on this machine)')
    expect(await lab.ok('find', 'kick')).toBe('Drums/kick.wav (not on this machine)')
    expect(JSON.parse(await lab.ok('find', 'kick', '--json'))).toMatchObject([{path: 'Drums/kick.wav', held: false}])
    const status = await lab.ok('status')
    expect(status).toContain('3 samples, 12 bytes\nNot held on this machine: 2 samples, 9 bytes; to see which folders, type: sample-library hold\n')
    expect(status).toContain('Nothing unrecorded.')
    expect(JSON.parse(await lab.ok('status', '--json'))).toMatchObject({notHeld: {samples: 2, bytes: 9}})
    expect(await lab.ok('check')).toContain('Everything is in order.')
})

it('every other command says what it does to a folder that holds only a part', async () => {
    expect(await lab.ok('mv', 'Bass/sub.wav', 'Bass/low.wav')).not.toContain('On this machine')
    await lab.ok('release', 'Drums')
    expect(await lab.ok('mv', 'Bass/low.wav', 'Drums/low.wav')).toContain('  On this machine: 1 file leaves the folder, and 0 samples begin to belong here')
    expect(await lab.ok('mv', 'Drums/low.wav', 'Bass/low.wav', '--dry-run')).toContain('  On this machine: 0 files leave the folder, and 1 sample begins to belong here')
    lab.write('Samples/Drums/ride.wav', 'ride')
    expect(await lab.ok('record')).toContain('On this machine: 1 file leaves the folder')
    expect(lab.snapshot()).toEqual({})
})

it('asks above 100 samples', async () => {
    Array.from({length: 101}, (_, n) => lab.write(`Samples/Many/${n}.wav`, `n${n}`))
    await lab.ok('record', '--yes')
    const before = lab.snapshot()
    const refused = await lab.cli('release', 'Many')
    expect(refused).toMatchObject({code: 3, err: expect.stringContaining('Run it again with --yes')})
    const asked = await run(['release', 'Many'], lab.env, {answer: false})
    expect(asked).toMatchObject({code: 3, questions: ['Release Many (101 samples). On this machine: 101 files leave the folder, and 0 samples begin to belong here. Continue?']})
    expect(lab.snapshot()).toEqual(before)
    expect((await run(['release', 'Many'], lab.env, {answer: true})).code).toBe(0)
    expect(lab.snapshot()).toEqual(FILES)
})

it('hold says that a sync brings the audio that is not here', async () => {
    await lab.ok('release', 'Drums')
    fs.rmSync(path.join(`${lab.folder}.library-data`, 'store'), {recursive: true})
    const held = await lab.cli('hold', 'Drums')
    expect(held.code).toBe(4)
    expect(held.out).toContain('Drums/kick.wav')
    expect(held.out).toMatch(/A connected machine that has the audio sends it with: sample-library sync$/)
    expect(lab.snapshot()).toEqual(BASS)
})

it('what only an archive has is told as to be fetched, before a change and after it', async () => {
    // As after a sync with an archive that has everything, of which this machine has let go of the drums.
    const data = `${lab.folder}.library-data`
    const id = '11111111-1111-4111-8111-111111111111'
    await savePeers(path.join(data, 'peers.json'),
        [{address: 'attic', program: 'sample-library', machine: {id, name: 'attic', archive: true}, lastSync: null, delivered: null, applied: false, problem: null}])
    await saveArchived({archived: path.join(data, 'archived')}, id, new Set(Object.values(FILES).map(hashOf)))
    await lab.ok('release', 'Drums')
    forget({data}, 'kick', 'snare')
    const told = ['The audio of these is not on this machine, but an archive said at the last sync with it that it has it. The next sync that reaches it puts '
        + 'them in place; until then their place in the folder stays as it is: sample-library sync (1):', '  Bass/kick.wav'].join('\n')

    const dry = await lab.ok('mv', 'Drums/kick.wav', 'Bass/kick.wav', '--dry-run')
    expect(dry).toContain(`${told}\nDry run: nothing was changed.`)
    expect(JSON.parse(await lab.ok('mv', 'Drums/kick.wav', 'Bass/kick.wav', '--dry-run', '--json'))).toMatchObject({toFetch: ['Bass/kick.wav']})
    const moved = await lab.cli('mv', 'Drums/kick.wav', 'Bass/kick.wav')
    // As with all else that is not in the folder yet.
    expect(moved.code).toBe(4)
    // Once: what was told before the change is not told again after it, if it is the same.
    expect(moved.out.split(told)).toHaveLength(2)
    expect(moved.out).toMatch(/Done: change \w+, 1 sample\.$/)
    expect(moved.out).not.toMatch(/missing|see check/)
    expect(lab.snapshot()).toEqual(BASS)

    // It is missing, but not lost, and check says what brings it.
    const checked = await lab.cli('check')
    expect(checked.code).toBe(1)
    expect(checked.out).toContain(told)
    expect(checked.out).not.toMatch(/Stored audio that is missing|cannot be put back|the next change puts them back|Samples affected/)
    expect(JSON.parse((await lab.cli('check', '--json')).out)).toMatchObject(
        {ok: false, missing: [hashOf('kick')], awaited: [hashOf('kick')], affected: ['Bass/kick.wav'], toFetch: ['Bass/kick.wav'], archivedLists: []})
    // What no archive has is told apart from it.
    forget({data}, 'sub')
    await saveArchived({archived: path.join(data, 'archived')}, id, new Set(['kick', 'snare'].map(hashOf)))
    const both = await lab.cli('check')
    expect(both.out).toContain(told)
    expect(both.out).toContain(`Stored audio that is missing (1):\n  ${hashOf('sub')}\n`)
    expect(both.out).toContain('Samples affected by that (1):\n  Bass/sub.wav')
    fs.writeFileSync(path.join(data, 'archived', id), 'no list')
    expect((await lab.cli('check')).out).toMatch(/Stored audio that is missing \(2\)[^]*The list of what an archive has confirmed to have could not be read/)
    await saveArchived({archived: path.join(data, 'archived')}, id, new Set(Object.values(FILES).map(hashOf)))
    fs.writeFileSync(storedFile({data}, 'sub'), 'sub')

    const removed = await lab.ok('rm', 'Bass/kick.wav')
    expect(removed).not.toContain('an archive said')
    const change = await lastChange()
    const undone = await lab.cli('undo', change, '--json')
    expect([undone.code, JSON.parse(undone.out)]).toMatchObject([4, {affected: 1, missing: [], toFetch: ['Bass/kick.wav']}])
    const held = await lab.cli('hold', 'Drums')
    expect(held.code).toBe(4)
    expect(held.out).toContain('(2):\n  Bass/kick.wav\n  Drums/snare.wav')
    expect(held.out).not.toMatch(/missing|see check|A connected machine/)

    // An import that says that the folder is up to date would be wrong.
    lab.write('Old/new.wav', 'new')
    const imported = await lab.cli('import', path.join(lab.root, 'Old'))
    expect(imported.out).toContain('(2):\n  Bass/kick.wav\n  Drums/snare.wav')
    expect(imported.code).toBe(4)

    // In a folder that is not held nothing is to be fetched.
    expect((await lab.cli('release', 'Drums')).out).toContain(told)
    await lab.cli('rm', 'Drums/snare.wav')
    const away = await lab.cli('undo', await lastChange())
    expect(away.out).toContain('restore Drums/snare.wav')
    expect(away.out).toContain(told)
})

it('a file of the owner where a sample is not held is told of without promising that sample, and what is printed can be typed', async () => {
    await lab.ok('release', 'Drums')
    lab.write('Samples/Drums/kick.wav', 'mine')
    const status = await lab.ok('status')
    expect(status).toContain('which this machine does not hold')
    expect(status).not.toContain('put in its place')
    expect(await lab.ok('record', '--dry-run', '.').catch(String)).not.toContain('put in its place')
    const [rename, record, ...others] = commandsAfter(status, 'For Drums/kick.wav, type', {'<new name>': 'my kick'})
    expect(others).toEqual([])
    const [from, to] = wordsOf(rename.replace('mv -i ', ''), 0)
    fs.renameSync(from, to)
    expect(await type(record)).toMatchObject({code: 0, err: ''})
    // It is recorded in a folder that is not held.
    expect(lab.snapshot()).toEqual(BASS)
    expect(await lab.ok('ls', 'Drums')).toContain('Drums/my kick (not on this machine)')
})

it('a file that has just the sound of the sample there is not to be recorded again', async () => {
    await lab.ok('release', 'Drums')
    // As after a record in a released folder that was killed, if the state of the folder is lost as well.
    lab.write('Samples/Drums/ride.wav', 'ride')
    const deps = depsWith(stoppingAt('committed'))
    expect((await run(['record'], lab.env, {deps})).code).toBe(4)
    fs.rmSync(path.join(`${lab.folder}.library-data`, 'folder-state'))
    await lab.cli('record', '--dry-run')
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/ride.wav': 'ride'})

    const status = await lab.ok('status')
    expect(status).toContain('the very sound')
    expect(status).not.toContain('sample-library record')
    expect((await lab.cli('record', 'Drums/ride.wav')).err).toContain('sample-library status')
    const [remove, holding, ...others] = status.split('\n').map(line => line.trim()).filter(line => /^(rm -i|sample-library hold) '?\//.test(line))
    expect(others).toEqual([])
    expect(await type(holding)).toMatchObject({code: 0, err: ''})
    expect(lab.snapshot()).toEqual({...FILES, 'Drums/ride.wav': 'ride'})
    expect(await lab.ok('status')).toContain('Nothing unrecorded.')

    await lab.ok('release', 'Drums')
    lab.write('Samples/Drums/ride.wav', 'ride')
    execFileSync('/bin/sh', ['-c', remove], {input: 'y\n', stdio: ['pipe', 'pipe', 'pipe']})
    expect(lab.snapshot()).toEqual(BASS)
    expect(await lab.ok('status')).toContain('Nothing unrecorded.')
})

describe.each([['damaged', damage], ['missing', forget]] as const)('such a file where the stored copy is %s', (_, spoil) => {
    it.each(["Kit's $1/kick.wav", 'kick.wav'])('is never to be removed, and what is printed stores its audio again: %s', async name => {
        await lab.ok('mv', 'Drums/kick.wav', name)
        await lab.ok('release', name.includes('/') ? path.dirname(name) : lab.folder)
        lab.write(path.join('Samples', name), 'kick')
        const store = {data: `${lab.folder}.library-data`}
        spoil(store, 'kick')

        const status = await lab.ok('status')
        expect(status).toContain('the very sound')
        expect(status).toContain('do not remove it')
        expect(status).not.toMatch(/rm -i|sample-library record|can be removed|is stored/)
        const lines = status.split('\n')
        const from = lines.indexOf(`    For ${name}, type`) + 1
        expect(from).toBeGreaterThan(0)
        const commands = lines.slice(from).filter(line => line.startsWith('      ')).map(line => line.trim())
        expect(commands).toHaveLength(3)
        for (const command of commands.map(text => text.replaceAll('<a new folder outside the library>', path.join(lab.root, 'my copy')))) {
            if (command.startsWith('sample-library ')) {
                expect(await type(command)).toMatchObject({code: 0})
            } else {
                execFileSync('/bin/sh', ['-c', command], {cwd: '/', stdio: 'pipe'})
            }
            expect(lab.snapshot()[name]).toBe('kick')
        }
        expect(fs.readFileSync(storedFile(store, 'kick'), 'utf8')).toBe('kick')
        expect(await lab.ok('check')).not.toMatch(/damaged|missing/)
        // No second sample of it, and only now it can go.
        expect((await lab.ok('ls')).split('\n')).toHaveLength(3)
        expect(await lab.ok('status')).toContain(`rm -i `)
        await lab.ok('hold', lab.folder)
        expect(lab.snapshot()[name]).toBe('kick')
    })
})

it('import says what it does to a folder that holds only a part', async () => {
    const old = path.join(lab.root, 'Old')
    lab.write('Old/Drums/ride.wav', 'ride')
    expect(await lab.ok('import', old, '--dry-run')).not.toContain('On this machine')
    await lab.ok('release', 'Drums')
    const line = '  On this machine: 0 files leave the folder, and 0 samples begin to belong here'
    expect(await lab.ok('import', old, '--dry-run')).toContain(line)
    expect(await lab.ok('import', old)).toContain(line)
    expect(lab.snapshot()).toEqual(BASS)
})

it('what the refusals name can be typed as it stands', async () => {
    // A single sample.
    const single = await lab.cli('release', 'Drums/kick.wav')
    expect(single.code).toBe(1)
    expect(commandsIn(single)).toHaveLength(1)
    expect((await type(commandsIn(single)[0])).code).toBe(0)
    expect(lab.snapshot()).toEqual(BASS)

    // The role of an archive.
    const archive = await lab.cli('machine', '--archive')
    expect(archive.code).toBe(1)
    expect((await type(commandsIn(archive)[0])).code).toBe(0)
    expect(lab.snapshot()).toEqual(FILES)
    await lab.ok('machine', '--archive')
    const onArchive = await lab.cli('release', 'Drums')
    expect(onArchive.code).toBe(1)
    expect((await type(commandsIn(onArchive)[0])).code).toBe(0)

    // An undo, of a folder whose name a shell would take apart.
    await lab.ok('mv', 'Drums', "It's $HOME/Kit")
    await lab.ok('release', "It's $HOME")
    const change = await lastChange()
    const undo = await lab.cli('undo', change)
    expect(undo.code).toBe(1)
    expect(await type(commandsIn(undo)[0])).toMatchObject({code: 0, err: ''})
    expect(await lab.ok('hold')).toBe('This machine holds the whole library.')
    expect((await lab.cli('undo', change)).err).toContain('nothing left to reverse')
})

it('an undo that takes two commands leaves what was held before', async () => {
    await lab.ok('release', 'Drums')
    await lab.ok('mv', 'Drums/kick.wav', 'Drums/Best/kick.wav')
    await lab.ok('hold', 'Drums/Best')
    const before = await lab.ok('hold')
    await lab.ok('hold', '--only', 'Bass')
    const commands = commandsIn(await lab.cli('undo', await lastChange()))
    expect(commands.length).toBeGreaterThan(1)
    for (const command of commands) {
        expect(await type(command)).toMatchObject({code: 0, err: ''})
    }
    expect(await lab.ok('hold')).toBe(before)
    expect(lab.snapshot()).toEqual({...BASS, 'Drums/Best/kick.wav': 'kick'})
})

it('bad usage exits 2 and changes nothing', async () => {
    for (const argv of [['release'], ['hold', '--only'], ['release', 'Drums', '--only'], ['release', ''], ['release', '/'], ['ls', '--only']]) {
        expect([argv, (await lab.cli(...argv)).code]).toEqual([argv, 2])
    }
    for (const argv of [['release', 'Hats'], ['hold', 'Drums']]) {
        expect([argv, (await lab.cli(...argv)).code]).toEqual([argv, 1])
    }
    expect(lab.snapshot()).toEqual(FILES)
})
