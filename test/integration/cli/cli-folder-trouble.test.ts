/** What the command line says of files and paths that the library cannot use as they are, and that its advice works. */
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
