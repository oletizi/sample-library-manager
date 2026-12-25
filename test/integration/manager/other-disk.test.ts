/** Adding files from another disk, such as a USB stick: here a small disk image, so only on macOS. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {carryOut, createLibraryLab, filesIn, LibraryLab} from "./library-lab"

const onMac = process.platform === 'darwin' ? test : test.skip

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

onMac('files on another disk are added like any others', async () => {
    const library = await lab.init({'k.wav': 'k'})
    const image = path.join(lab.root, 'stick.dmg')
    const stick = path.join(lab.root, 'stick')
    fs.mkdirSync(stick)
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '4m', '-fs', 'HFS+', '-volname', 'stick', image])
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', stick, image])
    try {
        expect(fs.statSync(stick).dev).not.toBe(fs.statSync(lab.folder).dev)
        fs.mkdirSync(path.join(stick, 'Kicks'))
        fs.writeFileSync(path.join(stick, 'Kicks/a.wav'), 'a')
        const near = lab.writeOutside('b.wav', 'b')
        const result = await carryOut(library, {kind: 'add', sources: [path.join(stick, 'Kicks'), near], into: ''})
        expect(result).toMatchObject({affected: 2, kept: []})
        expect(lab.snapshot()).toEqual({'k.wav': 'k', 'Kicks/a.wav': 'a', 'b.wav': 'b'})
        expect(fs.readFileSync(path.join(stick, 'Kicks/a.wav'), 'utf8')).toBe('a')

        const [{id}] = await library.log({limit: 1})
        const restored = path.join(stick, 'restored')
        expect(await library.restore(id, restored)).toEqual({written: 3})
        expect(filesIn(restored)).toEqual(lab.snapshot())
    } finally {
        execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', stick])
    }
})
