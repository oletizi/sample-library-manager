/** Advice other than that on conflicts, followed as it is printed for names that other programs use for files of their own. */
import fs from "node:fs"
import path from "node:path"
import {LibraryPath} from "@/manager/types"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed} from "../manager/library-lab"
import {damage, forget, storedFile} from "../manager/import-lab"
import {recordAs} from "../manager/skipped-lab"
import {createTwin, edit, pull, stateOf} from "../manager/twin-lab"
import {cliOn, commandsAfter, typeOn} from "./printed-commands"

jest.setTimeout(60_000)

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

const FILES = {'kick.wav': 'kick', 'pad.wav': 'pad'}
const LISTED: readonly LibraryPath[] = ['Drums/kick.asd', 'PAResources/Deep/kick.wav']

let lab: LibraryLab
let elsewhere: string
beforeEach(async () => {
    lab = createLibraryLab()
    await lab.init(FILES)
    elsewhere = path.join(lab.root, 'elsewhere')
    fs.mkdirSync(elsewhere)
})
afterEach(() => lab.cleanUp())

async function put(name: LibraryPath, at = lab): Promise<void> {
    await recordAs(at, 'kick.wav', name)
    await (await at.open()).finishPending()
}
const status = async (): Promise<string> => (await cliOn(lab, 'status')).out
const statusIsClean = async () => expect(await status()).toContain('Nothing unrecorded.')
const samples = async () => listed(await lab.open())

describe('an edit that was matched by its place only', () => {
    beforeEach(() => elsewhere = `${elsewhere}/it's here`)

    async function loseState(name: LibraryPath): Promise<string> {
        await put(name)
        await edit(lab, name, 'kick 2')
        lab.write(name, 'mine')
        fs.rmSync(stateOf(lab))
        fs.mkdirSync(elsewhere)
        return status()
    }
    const words = {'<a folder outside the library>': '$ELSEWHERE', '<new name>': 'my own.wav'}
    /** The folder has a quote in its name, so it is put in as the shell would have it. */
    const typed = (out: string, label: string): string[] =>
        commandsAfter(out, label, words).map(line => line.replaceAll('$ELSEWHERE', elsewhere.replace("'", "'\\''")))

    it.each(LISTED)('%s that is none: it is taken in from outside the library, and the sample gets its file back', async name => {
        const out = await loseState(name)
        expect(out).toMatch(/cannot take it in .* a name that other programs give to files of their own/)
        const commands = typed(out, 'If it is not')
        expect(commands).toHaveLength(2)
        for (const command of commands) {
            await typeOn(lab, command)
        }
        const all = {'pad.wav': 'pad', [name]: 'kick 2', 'my own.wav': 'mine'}
        expect(await samples()).toEqual(hashes(all))
        expect(lab.snapshot()).toEqual(all)
        await statusIsClean()
    })

    it.each(LISTED)('%s that is one: record keeps it', async name => {
        const commands = typed(await loseState(name), 'If it is an edit')
        expect(commands).toHaveLength(1)
        await typeOn(lab, commands[0])
        expect(Object.values(await samples()).sort()).toEqual(Object.values(hashes({a: 'pad', b: 'kick 2', c: 'mine'})).sort())
        await statusIsClean()
    })

    it('is told of apart from one with an ordinary name, each with its own commands', async () => {
        await loseState('Drums/kick.asd')
        lab.write('pad.wav', 'mine too')
        const out = await status()
        const [ordinary, skipped] = [out.indexOf('For pad.wav'), out.indexOf('For Drums/kick.asd')]
        expect(ordinary).toBeGreaterThan(-1)
        expect(skipped).toBeGreaterThan(ordinary)
        expect(out.slice(ordinary, skipped)).not.toContain('outside the library')
        expect(out.slice(skipped)).toContain('outside the library')
    })

    it('with a name that cannot be typed is not said to be renamed where it is', async () => {
        const out = await loseState('Drums/ki\u0007ck.asd')
        expect(out).toMatch(/move the file out of the library/)
        expect(out).not.toMatch(/rename the file first/)
    })
})

describe('skipped files in a folder that has the name of a sample', () => {
    let theirs: LibraryLab
    beforeEach(async () => {
        theirs = createTwin(lab)
        await put('Hats', theirs)
        lab.write('Hats/a.asd', 'warp')
    })
    afterEach(() => theirs.cleanUp())

    it('with files of the owner\'s: those are not moved out of the library with it', async () => {
        lab.write('Hats/mine.wav', 'mine')
        await pull(lab, theirs)
        const out = await status()
        expect(out).toContain('Files that other programs left where the library has a sample')
        expect(out).not.toContain('<a folder outside the library>')
        expect(out).toContain('Hats holds other files too')
        for (const command of commandsAfter(out, 'For Hats/mine.wav, type', {'<new name>': 'My hats'})) {
            await typeOn(lab, command)
        }
        const all = {'pad.wav': 'pad', Hats: 'kick', 'My hats/mine.wav': 'mine'}
        expect(await samples()).toEqual(hashes(all))
        expect(lab.snapshot()).toEqual({...all, 'My hats/a.asd': 'warp'})
        await statusIsClean()
    })

    it('with an edit of a sample that was moved away: that went along with its sample, and stays in the library', async () => {
        await carryOut(await lab.open(), {kind: 'add', sources: [lab.writeOutside('hat.wav', 'hat')], into: 'Hats'})
        const other = createTwin(lab)
        try {
            await carryOut(await other.open(), {kind: 'move', from: 'Hats/hat.wav', to: 'hat.wav'})
            await put('Hats', other)
            lab.write('Hats/hat.wav', 'hat 2')
            await pull(lab, other)
        } finally {
            other.cleanUp()
        }
        const out = await status()
        expect(out).toContain('Edited but not recorded')
        for (const command of commandsAfter(out, 'For Hats/a.asd, type', {'<a folder outside the library>': elsewhere})) {
            await typeOn(lab, command)
        }
        expect(fs.readdirSync(path.join(elsewhere, 'Hats'))).toEqual(['a.asd'])
        await typeOn(lab, 'sample-library record')
        expect(lab.snapshot()).toEqual({'pad.wav': 'pad', Hats: 'kick', 'hat.wav': 'hat 2'})
        await statusIsClean()
    })

    it('with a link: that is told of before the folder is moved out of the library', async () => {
        fs.symlinkSync(lab.writeOutside('far.wav', 'far'), path.join(lab.folder, 'Hats/far.wav'))
        await pull(lab, theirs)
        const out = await status()
        expect(out).toMatch(/Cannot be stored [^]*Hats\/far.wav/)
        expect(out).toContain('Hats holds other files too')
        fs.rmSync(path.join(lab.folder, 'Hats/far.wav'))
        expect(await status()).toContain('<a folder outside the library>')
    })
})

describe('what a refusal suggests', () => {
    it('mv into a folder whose name is on the list is refused for that, and not with a command that is refused too', async () => {
        fs.mkdirSync(path.join(lab.folder, 'PAResources'))
        for (const to of ['PAResources', 'PAResources/', 'New/PAResources/']) {
            const {code, err} = await cliOn(lab, 'mv', 'kick.wav', to)
            expect({to, code, err}).toEqual({to, code: 1, err: expect.stringContaining('other programs leave')})
            expect(err).not.toContain('Did you mean')
        }
    })

    it('mv of a sample with such a name into a folder: the command that it suggests works', async () => {
        await put('Drums/kick.asd')
        lab.write('Loops/x.asd', 'warp')
        const {code, err} = await cliOn(lab, 'mv', 'Drums/kick.asd', 'Loops')
        expect(code).toBe(1)
        await typeOn(lab, /Did you mean: (.*)$/.exec(err)?.[1] ?? 'false')
        expect(lab.read('Loops/kick.asd')).toBe('kick')
    })

    it('add of a skipped file in the library folder does not send the owner to record alone', async () => {
        lab.write('Drums/x.asd', 'warp')
        lab.write('own.wav', 'own')
        expect((await cliOn(lab, 'add', path.join(lab.folder, 'own.wav'))).err).not.toContain('skips')
        for (const name of ['Drums/x.asd', 'PAResources/a.wav']) {
            lab.write(name, 'x')
            const {code, err} = await cliOn(lab, 'add', path.join(lab.folder, name))
            expect({name, code, err}).toEqual({name, code: 1, err: expect.stringMatching(/use record .*record skips files with names/s)})
        }
    })
})

describe('what status and check say of a sample with such a name', () => {
    it.each(LISTED)('%s, edited: record; gone: the next change puts it back', async name => {
        await put(name)
        lab.write(name, 'kick 2')
        expect(await status()).toContain('Edited but not recorded; run: sample-library record')
        await typeOn(lab, 'sample-library record')
        await statusIsClean()
        lab.remove(name)
        expect(await status()).toContain('the next change puts them back')
        await typeOn(lab, 'sample-library mv pad.wav soft.wav')
        expect(lab.read(name)).toBe('kick 2')
        await statusIsClean()
    })

    it('its audio is damaged: import takes it from an older copy once the file there has another name, as is said', async () => {
        const [name] = LISTED
        await put(name)
        damage(lab, 'kick')
        const old = path.join(lab.root, 'outside/old')
        lab.writeOutside(`old/${name}`, 'kick')
        const {code, out} = await cliOn(lab, 'check')
        expect(code).toBe(1)
        expect(out).toMatch(/import <old folder>/)
        expect(out).toContain(`import skips files with names that other programs use, such as ${name}`)
        fs.renameSync(path.join(old, name), path.join(old, 'Drums/kick.wav'))
        expect(await cliOn(lab, 'import', old, '--leave', '.')).toMatchObject({code: 0})
        expect(fs.readFileSync(storedFile(lab, 'kick'), 'utf8')).toBe('kick')
        expect(await cliOn(lab, 'check')).toMatchObject({code: 0})
    })

    it('import can move it to where an older copy has its audio, by the option that it prints', async () => {
        await put(LISTED[0])
        const old = path.dirname(path.dirname(lab.writeOutside('old/New/kick.wav', 'kick')))
        const {code, out} = await cliOn(lab, 'import', old)
        expect(code).toBe(3)
        const [, option] = /move the samples to where these files are: (.*)$/m.exec(out) ?? []
        expect(await cliOn(lab, 'import', old, ...option.split(' '))).toMatchObject({code: 0})
        expect(lab.snapshot()).toEqual({'pad.wav': 'pad', 'New/kick.wav': 'kick'})
    })

    it('its audio is nowhere: sync says the same where it names import', async () => {
        await put(LISTED[0])
        forget(lab, 'kick')
        lab.remove(LISTED[0])
        const {code, out} = await cliOn(lab, 'sync')
        expect(code).toBe(4)
        expect(out).toMatch(/import <old folder>[^]*import skips files with names that other programs use, such as Drums\/kick.asd/)
    })

    it('of samples with other names nothing is said about that', async () => {
        damage(lab, 'kick')
        expect((await cliOn(lab, 'check')).out).not.toContain('import skips')
    })
})
