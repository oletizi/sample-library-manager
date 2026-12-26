/** What status says of a file of the owner's where a merge brought a sample, and that the commands it prints put that right. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {carryOut, createLibraryLab, LibraryLab} from "../manager/library-lab"
import {createTwin, expectBoth, pull} from "../manager/twin-lab"
import {Ran, run} from "./cli-lab"

const FILES = {'kick.wav': 'kick', 'pad.wav': 'pad'}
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

function cli(...argv: string[]): Promise<Ran> {
    const config = path.join(ours.root, 'config.json')
    fs.writeFileSync(config, JSON.stringify({version: 1, folder: ours.folder}))
    return run(argv, {SAMPLE_LIBRARY_CONFIG: config, HOME: ours.root})
}

it.each([
    ["Drums/owner's hat.wav", 'Drums', "Drums/owner's hat.wav", 'Drums/my hat.wav'],
    ['Drums', 'Drums/New', 'Drums', 'my hat.wav'],
    ["Hats/mine.wav", '', 'Hats', 'my hat.wav/mine.wav'],
])('%s, where a sample came', async (file, into, at, renamed) => {
    const name = into === 'Drums/New' ? 'hat.wav' : path.basename(at)
    await carryOut(await theirs.open(), {kind: 'add', sources: [theirs.writeOutside(name, 'theirs')], into})
    ours.write(file, 'mine')
    await pull(ours, theirs)
    const {out} = await cli('status')
    expect(out).toContain('Files of yours where the library has a sample of its own')
    expect(out).not.toContain('New files')
    expect(out).not.toContain('Not up to date')
    const skipped = await cli('record')
    expect(skipped).toMatchObject({code: 4, out: expect.stringContaining(`${file}: the library has a sample of its own there`)})

    const [rename, record] = out.split('\n').map(line => line.trim().replaceAll('<new name>', 'my hat.wav'))
        .filter(line => /^(?:mv -i|sample-library record) /.test(line))
    execFileSync('/bin/sh', ['-c', rename], {stdio: 'pipe'})
    const words = execFileSync('/bin/sh', ['-c', `printf '%s\\0' ${record}`]).toString().split('\0').slice(1, -1)
    expect(await cli(...words)).toMatchObject({code: 0})
    expect((await cli('status')).out).toContain('Nothing unrecorded.')
    await pull(theirs, ours)
    await expectBoth([ours, theirs], {...FILES, [path.posix.join(into, name)]: 'theirs', [renamed]: 'mine'})
})
