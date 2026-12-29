/** Skipped folders that cannot be read: nobody knows how many files are in them, or whether all are of other programs, so they are named. */
import fs from "node:fs"
import path from "node:path"
import {CliLab, createCliLab} from "./cli-lab"

const test = process.getuid?.() === 0 ? it.skip : it

let lab: CliLab
let closed: string[]
beforeEach(() => {
    lab = createCliLab()
    closed = []
})
afterEach(() => {
    closed.forEach(folder => fs.chmodSync(folder, 0o755))
    lab.cleanUp()
})

function close(...folders: readonly string[]): void {
    for (const folder of folders) {
        fs.chmodSync(folder, 0)
        closed.push(folder)
    }
}

/** An older copy with 50 files in a folder that cannot be read. */
function oldCopy(files: Record<string, string>): string {
    for (let n = 0; n < 50; n++) {
        lab.write(`Old/Deep/PAResources/${n}.wav`, `maybe a sample ${n}`)
    }
    Object.entries(files).forEach(([name, content]) => lab.write(`Old/${name}`, content))
    close(path.join(lab.root, 'Old/Deep/PAResources'))
    return path.join(lab.root, 'Old')
}

const TITLE = 'Folders of other programs that were skipped, but cannot be read, so it is not known what is in them'
const UNKNOWN = 'It is not known what is in this folder of another program, as it cannot be read'

describe('import', () => {
    test('names them beside the number of files, and in the closing statement, which says that what is in them is not known', async () => {
        await lab.init({'kick.wav': 'kick'})
        const old = oldCopy({'kick.wav': 'kick', 'kick.wav.asd': 'warp'})
        for (const more of [['--dry-run'], []]) {
            const {code, out} = await lab.cli('import', old, ...more)
            expect(code).toBe(0)
            const lines = out.split('\n')
            const from = lines.findIndex(line => line.startsWith('Skipped'))
            expect(lines.slice(from, from + 4)).toEqual([
                `Skipped 1 file that other programs left (such as .asd). They were not taken in, and stay in ${old}.`,
                `${TITLE} (1):`, '  Deep/PAResources',
                `The audio of every other file in ${old} is in this machine's library. ${UNKNOWN}: Deep/PAResources`,
            ])
        }
        const told = {metadataFiles: 1, unreadableMetadataFolders: ['Deep/PAResources']}
        expect(JSON.parse(await lab.ok('import', old, '--dry-run', '--json'))).toMatchObject({...told, comparison: {...told, allHeld: true}})
        expect(JSON.parse(await lab.ok('import', old, '--json'))).toMatchObject({...told, comparison: {...told, allHeld: true}})
    })

    test('never speaks of every file if there is such a folder and no other skipped file', async () => {
        await lab.init({'kick.wav': 'kick'})
        const out = await lab.ok('import', oldCopy({'kick.wav': 'kick'}))
        expect(out).toContain('The audio of every other file in')
        expect(out).toContain(`${UNKNOWN}: Deep/PAResources`)
        expect(out).toContain(`${TITLE} (1):\n  Deep/PAResources`)
        expect(out).not.toContain('Skipped')
    })

    test('says so too if not all is held, and if there is nothing else', async () => {
        await lab.init({'kick.wav': 'kick'})
        const old = oldCopy({})
        const {code, out} = await lab.cli('import', old)
        expect(code).toBe(4)
        expect(out).toContain(`There are no other files in ${old}`)
        expect(out).toContain(`${UNKNOWN}: Deep/PAResources`)
        lab.write('Old/new.wav', 'new')
        const dry = await lab.ok('import', old, '--dry-run')
        expect(dry).toContain('Not every other file in')
        expect(dry).toContain(`${UNKNOWN}: Deep/PAResources`)
        expect(dry).not.toContain('is in this machine\'s library')
    })

    test('names all of many before the closing statement, which names the first', async () => {
        await lab.init({'kick.wav': 'kick'})
        const old = path.join(lab.root, 'Old')
        lab.write('Old/kick.wav', 'kick')
        const names = Array.from({length: 24}, (_, n) => `${String.fromCharCode(97 + n)}/PAResources`)
        names.forEach(name => lab.write(`Old/${name}/a.png`, 'art'))
        close(...names.map(name => path.join(old, name)))
        const out = await lab.ok('import', old)
        expect(out).toContain(`${TITLE} (24):\n${names.map(name => `  ${name}\n`).join('')}`)
        expect(out).toContain('It is not known what is in these 24 folders of other programs, as they cannot be read: '
            + 'a/PAResources, b/PAResources, c/PAResources, d/PAResources, e/PAResources and 19 more')
    })
})

test('init, add and record name them, and count them for no files', async () => {
    lab.write('Samples/kick.wav', 'kick')
    lab.write('Samples/kick.wav.asd', 'warp')
    lab.write('Samples/Drums/PAResources/a.png', 'art')
    close(path.join(lab.folder, 'Drums/PAResources'))
    const made = await lab.ok('init', lab.folder, '--accept-double-space')
    expect(made).toContain(`Skipped 1 file that other programs left (such as .asd).\n${TITLE} (1):\n  Drums/PAResources`)

    lab.write('Pack/hat.wav', 'hat')
    lab.write('Pack/PAResources/a.png', 'art')
    const pack = path.join(lab.root, 'Pack')
    close(path.join(pack, 'PAResources'))
    for (const more of [['--dry-run'], []]) {
        const added = await lab.ok('add', pack, ...more)
        expect(added).toContain(`${TITLE} (1):\n  ${pack}/PAResources`)
        expect(added).not.toContain('Skipped')
    }

    lab.write('Samples/Drums/new.wav', 'new')
    lab.write('Samples/Bass/new.wav', 'new too')
    expect(await lab.ok('record', path.join(lab.folder, 'Bass'))).not.toContain(TITLE)
    expect(await lab.ok('record')).toContain(`Skipped 1 file that other programs left (such as .asd).\n${TITLE} (1):\n  Drums/PAResources`)
    const {code, err} = await lab.cli('record')
    expect(code).toBe(1)
    expect(err).toContain(`There is nothing to record. Skipped 1 file that other programs left (such as .asd). ${UNKNOWN}: Drums/PAResources`)
    lab.write('Samples/Drums/other.wav', 'other')
    expect(JSON.parse(await lab.ok('record', '--json'))).toMatchObject({metadataFiles: 1, unreadableMetadataFolders: ['Drums/PAResources']})

    for (const command of ['status', 'check']) {
        expect((await lab.cli(command)).out).not.toMatch(/PAResources|Skipped/)
    }
})

test('init and add tell of them with --json, and naming one is refused', async () => {
    lab.write('Samples/kick.wav', 'kick')
    lab.write('Samples/PAResources/a.png', 'art')
    const folder = path.join(lab.folder, 'PAResources')
    close(folder)
    expect(JSON.parse(await lab.ok('init', lab.folder, '--accept-double-space', '--json')))
        .toMatchObject({metadataFiles: 0, unreadableMetadataFolders: ['PAResources']})
    expect(await lab.cli('record', folder)).toMatchObject({code: 1, err: expect.stringContaining('other programs leave')})
    lab.write('Pack/Empty/PAResources/a.png', 'art')
    const inPack = path.join(lab.root, 'Pack/Empty/PAResources')
    close(inPack)
    expect(await lab.cli('add', path.join(lab.root, 'Pack')))
        .toMatchObject({code: 1, err: expect.stringContaining(`There are no files to add. ${UNKNOWN}: ${inPack}`)})
    // Whatever may be in it, nothing is put there.
    expect(await lab.cli('mv', path.join(lab.folder, 'kick.wav'), path.join(folder, 'kick.wav'))).toMatchObject({code: 1})
})
