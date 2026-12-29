import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {initLibrary} from "@/manager/sample-library"
import {carryOut, createLibraryLab, depsWith, hashes, LibraryLab, listed, refusal, runner, takingSpace} from "./library-lab"
import {hashOf} from "./sample-folder"

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

const OPTIONS = {machineName: 'studio', acceptDoubleSpace: true}
const onLinux = process.platform === 'linux'

/** Names and times of everything in the folder, with the contents. */
function everything(dir: string): object {
    return fs.readdirSync(dir, {recursive: true, encoding: 'utf8'}).sort().map(name => {
        const file = path.join(dir, name)
        const {mtimeMs, mode, ino} = fs.lstatSync(file)
        return {name, mtimeMs, mode, ino, content: fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'hex') : ''}
    })
}

/** Fails or changes a command before it runs. */
function runnerWith(change: (command: string, args: readonly string[]) => readonly string[]): CommandRunner {
    return {run: async (command, args, options) => runner.run(command, change(command, args), options)}
}

test('records every file and leaves the folder as it was', async () => {
    const files = {'Drums/kick.wav': 'kick', 'Drums/copy of kick.wav': 'kick', 'Presets/a.fxp': 'preset',
        'meta.json': '{}', 'empty.wav': '', 'Caf\u00e9/\u00fc.wav': 'accents'}
    Object.entries(files).forEach(([name, content]) => lab.write(name, content))
    fs.writeFileSync(path.join(lab.folder, '.DS_Store'), 'finder')
    fs.mkdirSync(path.join(lab.folder, 'Empty'))
    const before = everything(lab.folder)

    const library = await initLibrary(lab.folder, OPTIONS, depsWith())

    expect(everything(lab.folder)).toEqual(before)
    expect(library.folder).toBe(lab.folder)
    expect(await listed(library)).toEqual(hashes(files))
    Object.values(files).forEach(content => expect(lab.isStored(content)).toBe(true))
    expect(await library.status()).toMatchObject({
        samples: 6, bytes: 4 + 4 + 6 + 2 + 7, pending: false,
        scan: {missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []},
    })
    expect((await library.log()).map(({kind}) => kind)).toEqual(['init', 'init'])
    expect(lab.traces()).toEqual(['Samples.library-data'])
    const machine: unknown = JSON.parse(fs.readFileSync(path.join(lab.data, 'machine.json'), 'utf8'))
    expect(machine).toEqual({version: 2, id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'studio',
        sharesBlocks: expect.any(Boolean), archive: false})
})

test('an empty folder gives a library with only the first change', async () => {
    const library = await lab.init()
    expect(await library.log()).toHaveLength(1)
    expect(await library.status()).toMatchObject({samples: 0, bytes: 0, pending: false})
})

test('uses the real folder when it is given a link to it', async () => {
    lab.write('k.wav', 'k')
    fs.symlinkSync(lab.folder, path.join(lab.root, 'link'))
    const library = await initLibrary(path.join(lab.root, 'link'), OPTIONS, depsWith())
    expect(library.folder).toBe(lab.folder)
    expect(lab.traces()).toEqual(['Samples.library-data'])
})

test('refuses links and names it cannot store, listing all of them', async () => {
    lab.write('k.wav', 'k')
    lab.write('bad\nname.wav', 'x')
    fs.symlinkSync('k.wav', path.join(lab.folder, 'link.wav'))
    fs.mkdirSync(path.join(lab.folder, 'Deep'))
    fs.symlinkSync('/nowhere', path.join(lab.folder, 'Deep/dangling'))
    const refused = await refusal(lab.init())
    expect(refused).toMatchObject({code: 'UNSUPPORTED_FILE'})
    expect([...refused.details].sort()).toEqual(['Deep/dangling', 'bad\nname.wav', 'link.wav'])
    expect(lab.traces()).toEqual([])
})

describe('a name that is too long for the library, which was there before', () => {
    const onMac = process.platform === 'darwin' ? test : test.skip
    // macOS allows 255 letters whatever bytes they take. Linux allows 255 bytes, which these are not when taken apart.
    const names = [`${'\u00e9'.repeat(100)}.wav`, `Drums/${'\u00fc'.repeat(110)}/deep.wav`]
    const told = [names[0], path.dirname(names[1])].sort()

    test.each(['init', 'afterwards'])('is left where it is and stops nothing: %s', async when => {
        const files = {'Drums/kick.wav': 'kick', 'pad.wav': 'pad'}
        const write = () => names.forEach((name, index) => lab.write(name, `long ${index}`))
        if (when === 'init') {
            write()
        }
        const library = await lab.init(files)
        if (when !== 'init') {
            write()
        }
        const expectTold = async (): Promise<void> => {
            const {waiting, scan} = await library.status()
            expect({waiting, ...scan, unsupported: scan.unsupported.map(name => name.normalize('NFC')).sort()})
                .toMatchObject({waiting: [], missing: [], edited: [], unknown: [], unsupported: told})
            names.forEach((name, index) => expect(lab.read(name)).toBe(`long ${index}`))
        }
        expect(await listed(library)).toEqual(hashes(files))
        await expectTold()
        lab.write('Drums/kick.wav', 'kick 2')
        await carryOut(library, {kind: 'record'})
        await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kits'})
        await carryOut(library, {kind: 'delete', path: 'pad.wav'})
        expect(await listed(library)).toEqual(hashes({'Kits/kick.wav': 'kick 2'}))
        await expectTold()
        expect(await refusal(library.plan({kind: 'record', paths: [names[0]]}))).toMatchObject({code: 'UNSUPPORTED_FILE'})
        expect(await library.check()).toMatchObject({ok: true})
    })

    onMac('also one that only this disk allows', async () => {
        lab.write('\u4f60'.repeat(255), 'x')
        const library = await lab.init({'pad.wav': 'pad'})
        expect((await library.status()).scan.unsupported).toEqual(['\u4f60'.repeat(255)])
    })
})

test('refuses a second time', async () => {
    const library = await lab.init({'k.wav': 'k'})
    const {head} = await library.status()
    await expect(lab.init()).rejects.toMatchObject({code: 'ALREADY_EXISTS'})
    expect((await library.status()).head).toBe(head)
    expect(lab.traces()).toEqual(['Samples.library-data'])
})

test('refuses a disk that does not share blocks, unless the double space is accepted', async () => {
    const noSharing: CommandRunner = {
        run: async (command, args, options) => {
            if (args.includes('--reflink=always')) {
                return runner.run('/bin/sh', ['-c', 'echo "cp: failed to clone" >&2; exit 1'])
            }
            return runner.run(command, args.filter(arg => arg !== '-c' || path.basename(command) !== 'cp'), options)
        },
    }
    lab.write('k.wav', 'k')
    await expect(initLibrary(lab.folder, {...OPTIONS, acceptDoubleSpace: false}, depsWith({runner: noSharing, freeBytes: takingSpace()})))
        .rejects.toMatchObject({code: 'NO_BLOCK_SHARING'})
    expect(fs.existsSync(lab.data)).toBe(false)
    expect(fs.existsSync(`${lab.data}.partial`)).toBe(false)
    const library = await initLibrary(lab.folder, OPTIONS, depsWith({runner: noSharing, freeBytes: takingSpace()}))
    expect(await listed(library)).toEqual(hashes({'k.wav': 'k'}))
    const machine: unknown = JSON.parse(fs.readFileSync(path.join(lab.data, 'machine.json'), 'utf8'))
    expect(machine).toMatchObject({sharesBlocks: false})
})

test.each(['cp', 'git'])('one interrupted while %s runs can simply be run again', async program => {
    let calls = 0
    const failing = runnerWith((command, args) => {
        if (path.basename(command) === program && args.every(arg => !arg.includes('/probe-')) && ++calls === (program === 'git' ? 6 : 1)) {
            throw new Error('interrupted')
        }
        return args
    })
    await expect(lab.init({'Drums/k.wav': 'k', 'b.wav': 'b'}, {runner: failing})).rejects.toThrow('interrupted')
    expect(fs.existsSync(lab.data)).toBe(false)
    const library = await lab.init()
    expect(await listed(library)).toEqual(hashes({'Drums/k.wav': 'k', 'b.wav': 'b'}))
    expect(lab.traces()).toEqual(['Samples.library-data'])
})

test('what a killed one left behind is removed, copies locked in the Finder too', async () => {
    const left = path.join(`${lab.data}.partial`, 'staging', 'x')
    fs.mkdirSync(left, {recursive: true})
    fs.writeFileSync(path.join(left, 'copy.wav'), 'old')
    if (process.platform === 'darwin') {
        execFileSync('/usr/bin/chflags', ['uchg', path.join(left, 'copy.wav')])
    }
    const library = await lab.init({'k.wav': 'k'})
    expect(await listed(library)).toEqual(hashes({'k.wav': 'k'}))
    expect(lab.traces()).toEqual(['Samples.library-data'])
})

test('two at once make one library', async () => {
    lab.write('k.wav', 'k')
    const codes = await Promise.all([1, 2, 3].map(async () => {
        const making = initLibrary(lab.folder, OPTIONS, depsWith())
        return making.then(() => 'made', async () => (await refusal(making)).code)
    }))
    expect(codes.filter(code => code === 'made')).toHaveLength(1)
    codes.forEach(code => expect(['made', 'LOCKED', 'ALREADY_EXISTS']).toContain(code))
    expect(await listed(await lab.open())).toEqual(hashes({'k.wav': 'k'}))
    expect(lab.traces()).toEqual(['Samples.library-data'])
})

;(onLinux ? test : test.skip)('names that clash are listed together', async () => {
    lab.write('Kick.wav', 'a')
    lab.write('kick.wav', 'b')
    lab.write('other.wav', 'c')
    const refused = await refusal(lab.init())
    expect(refused).toMatchObject({code: 'PATH_TAKEN'})
    expect([...refused.details].sort()).toEqual(['Kick.wav', 'kick.wav'])
    expect(lab.traces()).toEqual([])
})

test('a file changed while it runs shows up as edited afterwards', async () => {
    let commits = 0
    const changing = runnerWith((command, args) => {
        // The second commit holds the records, so the copies are made by then.
        if (args.includes('fast-import') && ++commits === 2) {
            lab.write('k.wav', 'changed')
        }
        return args
    })
    const library = await lab.init({'k.wav': 'k', 'b.wav': 'b'}, {runner: changing})
    expect((await library.status()).scan.edited).toMatchObject([{path: 'k.wav', base: {hash: hashOf('k')}}])
    await carryOut(library, {kind: 'record'})
    expect(await listed(library)).toEqual(hashes({'k.wav': 'changed', 'b.wav': 'b'}))
})

test('a missing folder, a dangling link and a file are not sample folders', async () => {
    fs.symlinkSync('/nowhere/at/all', path.join(lab.root, 'dangling'))
    fs.writeFileSync(path.join(lab.root, 'file'), 'x')
    for (const name of ['missing', 'dangling', 'file']) {
        await expect(initLibrary(path.join(lab.root, name), OPTIONS, depsWith()))
            .rejects.toMatchObject({code: 'FOLDER_UNAVAILABLE'})
    }
    expect(fs.readdirSync(lab.root).sort()).toEqual(['Samples', 'dangling', 'file'])
})

test('refuses a folder that is a disk of its own, since its data would be on another', async () => {
    // Nothing is written there: this is found out first.
    await expect(initLibrary('/dev', OPTIONS, depsWith())).rejects.toMatchObject({code: 'FOLDER_UNAVAILABLE'})
})

test('a name that other machines would not take is refused, and nothing is made', async () => {
    for (const machineName of ['', '  ', 'a\nb', 'a\u001b[2J', 'a\u2028b', '\ud800', 'x'.repeat(256)]) {
        const error = await refusal(initLibrary(lab.folder, {...OPTIONS, machineName}, depsWith()))
        expect(error.code).toBe('BAD_RECORD')
        expect(error.message).toContain('--name')
        expect(error.message.length).toBeLessThan(500)
        expect(lab.traces()).toEqual([])
    }
})

test.each(["Jo's <big> Mac", 'Stu\u0308dio \u{1f941}', 'x'.repeat(255)])('the name %j is taken as it is', async machineName => {
    const library = await initLibrary(lab.folder, {...OPTIONS, machineName}, depsWith())
    expect((await library.machine()).name).toBe(machineName)
})
