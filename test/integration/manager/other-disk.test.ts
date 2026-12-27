/** Adding files from another disk, such as a USB stick: here a small disk image, so only on macOS. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {carryOut, createLibraryLab, filesIn, LibraryLab, runner} from "./library-lab"
import {restoreNamed} from "./restore-names"

const onMac = process.platform === 'darwin' ? test : test.skip

/** Makes a disk image with this file system, mounts it for the work and detaches it again. */
async function withDisk(format: string, work: (disk: string) => Promise<void>): Promise<void> {
    const image = path.join(lab.root, 'stick.dmg')
    const disk = path.join(lab.root, 'stick')
    fs.mkdirSync(disk)
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '16m', '-fs', format, '-volname', 'stick', image])
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', disk, image])
    try {
        expect(fs.statSync(disk).dev).not.toBe(fs.statSync(lab.folder).dev)
        await work(disk)
    } finally {
        execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', disk])
    }
}

/** The files without the `._` ones in which macOS keeps attributes on a disk that has no place for them. */
const ownFiles = (dir: string): Record<string, string> => Object.fromEntries(
    Object.entries(filesIn(dir)).filter(([name]) => !path.basename(name).startsWith('._')))

onMac('restores to exFAT the samples that have the names macOS gives its own files there', async () => {
    const files = {'b/._z': 'attributes', 'b/z': 'z', 'b/._alone': 'alone', '._top': 'top', 'top': 't'}
    const library = await lab.init(files)
    const [{id}] = await library.log({limit: 1})

    await withDisk('ExFAT', async disk => {
        expect(await library.restore(id, path.join(disk, 'new'))).toEqual({written: 5})
        expect(filesIn(path.join(disk, 'new'))).toMatchObject(files)
    })
})

onMac('restores to exFAT samples named like the files macOS makes there for folders', async () => {
    const files = {
        'd/f': 'f', '._d': 'beside d', 'a/b/f': 'f', 'a/._b': 'beside a/b', 'e/f': 'e', '._e/g': 'in ._e',
        '._x': 'x attributes', 'x': 'x', '._._x': 'more',
    }
    const library = await lab.init(files)
    const [{id}] = await library.log({limit: 1})

    await withDisk('ExFAT', async disk => {
        expect(await library.restore(id, path.join(disk, 'new'))).toEqual({written: 9})
        expect(filesIn(path.join(disk, 'new'))).toMatchObject(files)
    })
})

onMac('fails rather than lose a sample whose name exFAT takes for another', async () => {
    await lab.init()

    await withDisk('ExFAT', async disk => {
        const to = path.join(disk, 'new')
        for (const [one, other] of [['._\u03c3', '._\u03c2'], ['k/._A', 'k/._a']]) {
            const main = one.replace('._', '')
            await expect(restoreNamed(lab, {[one]: 'same', [main]: 'main', [other]: 'same'}, to))
                .rejects.toMatchObject({code: 'PATH_TAKEN', details: expect.arrayContaining([one, other])})
        }
        expect(fs.readdirSync(disk).filter(name => name.includes('new'))).toEqual([])
    })
})

onMac.each(['ExFAT', 'HFS+'])('restores to a %s disk, copying each file without cp', async format => {
    const files = {'a/kick.wav': 'kick', 'b/kick.wav': 'kick', 'c/d/other.wav': 'kick', 'b/snare.wav': 'snare', 'e': ''}
    await lab.init(files)
    let copies = 0
    const library = await lab.open({runner: {
        run: (command, args, options) => {
            copies += command.endsWith('cp') ? 1 : 0
            return runner.run(command, args, options)
        },
    }})
    const [{id}] = await library.log({limit: 1})

    await withDisk(format, async disk => {
        fs.mkdirSync(path.join(disk, 'empty'))
        for (const name of ['new', 'empty']) {
            expect(await library.restore(id, path.join(disk, name))).toEqual({written: 5})
            expect(ownFiles(path.join(disk, name))).toEqual(files)
        }
        expect(fs.readdirSync(disk).filter(name => name.includes('partial'))).toEqual([])
    })
    expect(copies).toBe(0)
})

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

onMac('files on another disk are added like any others', async () => {
    const library = await lab.init({'k.wav': 'k'})
    await withDisk('HFS+', async stick => {
        fs.mkdirSync(path.join(stick, 'Kicks'))
        fs.writeFileSync(path.join(stick, 'Kicks/a.wav'), 'a')
        const near = lab.writeOutside('b.wav', 'b')
        const result = await carryOut(library, {kind: 'add', sources: [path.join(stick, 'Kicks'), near], into: ''})
        expect(result).toMatchObject({affected: 2, kept: []})
        expect(lab.snapshot()).toEqual({'k.wav': 'k', 'Kicks/a.wav': 'a', 'b.wav': 'b'})
        expect(fs.readFileSync(path.join(stick, 'Kicks/a.wav'), 'utf8')).toBe('a')
    })
})
