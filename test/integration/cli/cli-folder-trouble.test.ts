/** What the command line says of files and paths that the library cannot use as they are, and that its advice works. */
import fs from "node:fs"
import path from "node:path"
import {carryOut, createLibraryLab, depsWith, stoppingAt} from "../manager/library-lab"
import {isRoot} from "../manager/locks"
import {createTwin, edit, mergeOnly, pull} from "../manager/twin-lab"
import {CliLab, createCliLab, run} from "./cli-lab"

let lab: CliLab
beforeEach(() => {
    lab = createCliLab()
})
afterEach(() => lab.cleanUp())

describe('a path that is too long for this disk', () => {
    const folders = Array.from({length: process.platform === 'linux' ? 41 : 10}, () => 'd'.repeat(100)).join('/')
    const long = `${folders}/kick.wav`

    it('is told by status, with a command that gives the sample another', async () => {
        await lab.init({'kick.wav': 'kick', 'pad.wav': 'pad'})
        const moved = await lab.cli('mv', 'kick.wav', long)
        expect(moved.code).toBe(4)
        expect(moved.out).toContain('the path is too long for this disk')
        const status = await lab.ok('status')
        expect(status).toContain('Their path is too long for this disk')
        expect(status).toContain(`sample-library mv ${long} <shorter path>`)
        expect(status).not.toContain('Not up to date')
        expect(await lab.ok('check')).toContain('Their path is too long for this disk')
        await lab.ok('mv', 'pad.wav', 'Pads/pad.wav').catch(() => undefined)
        expect(lab.snapshot()).toEqual({'kick.wav': 'kick', 'Pads/pad.wav': 'pad'})
        await lab.ok('mv', long, 'Drums/kick.wav')
        expect(lab.snapshot()).toEqual({'Drums/kick.wav': 'kick', 'Pads/pad.wav': 'pad'})
        expect(await lab.ok('status')).toContain('Nothing unrecorded.')
    })

    it('is told truly if the audio was edited with the move: the old file is gone, and its audio is stored', async () => {
        const ours = createLibraryLab()
        await ours.init({'kick.wav': 'kick', 'pad.wav': 'pad'})
        const theirs = createTwin(ours)
        try {
            await edit(theirs, 'kick.wav', 'kick 2')
            await carryOut(await theirs.open(), {kind: 'move', from: 'kick.wav', to: long})
            await pull(ours, theirs)
            expect(ours.snapshot()).toEqual({'pad.wav': 'pad'})
            expect([ours.isStored('kick'), ours.isStored('kick 2')]).toEqual([true, true])
            fs.writeFileSync(lab.config, JSON.stringify({version: 1, folder: ours.folder}))
            expect(await lab.ok('status')).toContain('unless another machine edited its audio too: then the old file is gone, '
                + 'and its audio is in the store')
        } finally {
            ours.cleanUp()
            theirs.cleanUp()
        }
    })

    it('a name that no library can have is refused at once', async () => {
        await lab.init({'kick.wav': 'kick'})
        const refused = await lab.cli('mv', 'kick.wav', `Drums/${'x'.repeat(256)}`)
        expect(refused).toMatchObject({code: 1, err: expect.stringContaining('This name is too long')})
        expect(await lab.ok('ls')).toBe('kick.wav')
    })
})

describe('a change that was stopped before the folder had followed it', () => {
    it.each(['committed', 'projected'] as const)('is told of before the lists, at %s, and the command given finishes it', async step => {
        await lab.init({'kick.wav': 'kick', 'pad.wav': 'pad'})
        lab.write('Samples/mine.wav', 'mine')
        const deps = depsWith(stoppingAt(step))
        expect((await run(['mv', 'kick.wav', 'Drums/kick.wav'], lab.env, {deps})).code).toBe(4)
        const lines = (await lab.ok('status')).split('\n')
        const told = lines.findIndex(line => line.startsWith('A change is not finished in the folder yet'))
        expect(lines[told]).toContain('Files that are on their way are in none of the lists below')
        expect(told).toBeGreaterThan(0)
        expect(lines.findIndex(line => line.startsWith('New files'))).toBeGreaterThan(told)
        const command = /type: sample-library (record --dry-run)\b/.exec(lines[told])?.[1] ?? ''
        const before = await lab.ok('log')
        await lab.cli(...command.split(' '))
        expect(await lab.ok('log')).toBe(before)
        expect(lab.snapshot()).toEqual({'Drums/kick.wav': 'kick', 'mine.wav': 'mine', 'pad.wav': 'pad'})
        const after = await lab.ok('status')
        expect(after).not.toContain('is not finished')
        expect(after).toContain('mine.wav')
        expect(after).not.toContain('kick.wav')
        // The same command where there is nothing to record.
        await lab.ok('record')
        expect((await lab.cli(...command.split(' '))).err).toContain('nothing to record')
    })
})

// Root can read everything.
const unlessRoot = isRoot ? it.skip : it

unlessRoot('check says when a sample behind an unreadable file comes back, and it does', async () => {
    const ours = createLibraryLab()
    await ours.init({'kick.wav': 'kick', 'pad.wav': 'pad'})
    const theirs = createTwin(ours)
    try {
        await carryOut(await theirs.open(), {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Hats'})
        ours.write('Hats', 'a file of the owner')
        const file = path.join(ours.folder, 'Hats')
        fs.chmodSync(file, 0o000)
        await pull(ours, theirs)
        fs.writeFileSync(lab.config, JSON.stringify({version: 1, folder: ours.folder}))
        const {code, out} = await lab.cli('check')
        expect(code).toBe(1)
        expect(out).toMatch(/file or folder that cannot be read.*once that can be read, or is gone.*\(1\):\n {2}Hats\/hat\.wav/)
        expect(out).not.toContain('The next change tries again')
        fs.rmSync(file)
        await carryOut(await ours.open(), {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
        expect(ours.read('Hats/hat.wav')).toBe('hat')
    } finally {
        ours.cleanUp()
        theirs.cleanUp()
    }
})

unlessRoot('check does not promise that a sample behind an unreadable file comes back if its audio is missing', async () => {
    const ours = createLibraryLab()
    await ours.init({'pad.wav': 'pad'})
    const theirs = createTwin(ours)
    try {
        await carryOut(await theirs.open(), {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: 'Hats'})
        ours.write('Hats', 'a file of the owner')
        fs.chmodSync(path.join(ours.folder, 'Hats'), 0o000)
        await mergeOnly(ours, theirs)
        fs.writeFileSync(lab.config, JSON.stringify({version: 1, folder: ours.folder}))
        const {out} = await lab.cli('check')
        expect(out).not.toContain('puts them in place')
        expect(out).toMatch(/Samples affected by that \(1\):\n {2}Hats\/hat\.wav/)
        expect(out).toMatch(/or the audio is missing.*\(1\):\n {2}Hats\/hat\.wav/)
    } finally {
        ours.cleanUp()
        theirs.cleanUp()
    }
})

it('check does not promise to put back a sample whose stored audio is missing', async () => {
    await lab.init({'kick.wav': 'kick', 'pad.wav': 'pad'})
    const store = path.join(`${lab.folder}.library-data`, 'store')
    const {content: {hash}} = JSON.parse(await lab.ok('ls', '--json'))[0]
    fs.rmSync(path.join(store, hash.slice(0, 2), hash))
    fs.rmSync(path.join(lab.folder, 'kick.wav'))
    fs.rmSync(path.join(lab.folder, 'pad.wav'))
    const {code, out} = await lab.cli('check')
    expect(code).toBe(1)
    const groups = out.split('\n').reduce<string[]>((found, line) =>
        line.startsWith('  ') ? [...found.slice(0, -1), `${found[found.length - 1]}\n${line}`] : [...found, line], [])
    expect(groups.filter(group => group.includes('the next change puts them back'))).toEqual([expect.stringMatching(/\(1\):\n  pad\.wav$/)])
    expect(groups.filter(group => group.includes('cannot be put back'))).toEqual([expect.stringMatching(/\(1\):\n  kick\.wav$/)])
})

// Root can read everything.
;(isRoot ? describe.skip : describe)('what cannot be read', () => {
    const at = (name: string): string => path.join(lab.folder, name)
    const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'pad.wav': 'pad'}
    beforeEach(() => lab.init(FILES))
    afterEach(() => fs.chmodSync(at('Drums'), 0o755))

    it('a file is told of by status, and commands that need it say what to do', async () => {
        lab.write('Samples/Drums/kick.wav', 'own')
        lab.write('Samples/new.wav', 'new')
        fs.chmodSync(at('Drums/kick.wav'), 0o000)
        fs.chmodSync(at('new.wav'), 0o000)
        const status = await lab.ok('status')
        expect(status).toContain('Cannot be read, so nobody can tell whether they were edited; make them readable')
        expect(status).toContain('(2):\n  new.wav\n  Drums/kick.wav')
        expect(status).not.toContain('Edited but')
        for (const words of [['rm', 'Drums/kick.wav'], ['record', 'Drums/kick.wav'], ['record', 'new.wav']]) {
            expect(await lab.cli(...words)).toMatchObject({code: 1, err: expect.stringMatching(/"(Drums\/kick|new)\.wav".*Make it readable/)})
        }
        const recorded = await lab.cli('record')
        expect(recorded.code).toBe(4)
        expect(recorded.out).toContain('new.wav: it cannot be read')
        expect(await lab.ok('mv', 'pad.wav', 'Pads/pad.wav')).toContain('1 sample')
        // As it is advised.
        fs.chmodSync(at('Drums/kick.wav'), 0o644)
        fs.chmodSync(at('new.wav'), 0o644)
        expect(await lab.ok('record')).toContain('2 samples')
        expect(await lab.ok('status')).toContain('Nothing unrecorded.')
    })

    it('a folder is told of by status, and commands about what may be in it say what to do', async () => {
        fs.chmodSync(at('Drums'), 0o000)
        const status = await lab.ok('status')
        expect(status).toContain('Folders that cannot be read, so it is not known which files are in them')
        expect(status).not.toContain('Missing from the folder')
        for (const words of [['rm', 'Drums/kick.wav'], ['rm', 'Drums'], ['mv', 'pad.wav', 'Drums/pad.wav'], ['record', 'Drums']]) {
            expect(await lab.cli(...words)).toMatchObject({code: 1, err: expect.stringMatching(/"Drums".*Make it readable/)})
        }
        expect(await lab.ok('mv', 'pad.wav', 'Pads/pad.wav')).toContain('1 sample')
        const check = await lab.cli('check')
        expect(check).toMatchObject({code: 1, out: expect.stringContaining('Could not be read in the folder')})
        fs.chmodSync(at('Drums'), 0o755)
        expect(await lab.ok('rm', 'Drums/kick.wav')).toContain('1 sample')
        expect(await lab.ok('check')).toContain('Everything is in order')
    })
})
