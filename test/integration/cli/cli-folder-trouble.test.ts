/** What the command line says of files and paths that the library cannot use as they are, and that its advice works. */
import fs from "node:fs"
import path from "node:path"
import {isRoot} from "../manager/locks"
import {CliLab, createCliLab} from "./cli-lab"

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

    it('a name that no library can have is refused at once', async () => {
        await lab.init({'kick.wav': 'kick'})
        const refused = await lab.cli('mv', 'kick.wav', `Drums/${'x'.repeat(256)}`)
        expect(refused).toMatchObject({code: 1, err: expect.stringContaining('This name is too long')})
        expect(await lab.ok('ls')).toBe('kick.wav')
    })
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
