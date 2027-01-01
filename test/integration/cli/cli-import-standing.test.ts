/** What `import` says about how the older copy stands, and while it reads. */
import {spawn} from "node:child_process"
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {savePeers} from "@/manager/sync/peers"
import {saveArchived} from "@/manager/sync/archived"
import {layoutFor} from "@/manager/layout"
import {depsWith} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {compiledCli} from "../sync/compiled-cli"
import {CliLab, createCliLab, run} from "./cli-lab"

let lab: CliLab
let old: string
beforeEach(async () => {
    lab = createCliLab()
    old = path.join(lab.root, 'old')
    fs.mkdirSync(old)
    await lab.init({'kick.wav': 'kick', 'sub.wav': 'sub'})
})
afterEach(() => lab.cleanUp())

const inOld = (files: Record<string, string>): void => Object.entries(files).forEach(([name, content]) => void lab.write(path.join('old', name), content))
const ALL_HERE = () => `The audio of every file in ${old} is in this machine's library.`
const preview = (): Promise<string> => lab.ok('import', old, '--dry-run')

/** Has the library know another machine, which has said that it holds these; null if it has not been asked yet. */
async function know(archive: boolean, contents: readonly string[] | null): Promise<void> {
    const layout = layoutFor(lab.folder)
    const id = randomUUID()
    const peer = {address: 'attic', program: 'sample-library', machine: {id, name: 'attic', archive}, delivered: null, applied: false, problem: null}
    await savePeers(layout.peers, [{...peer, lastSync: contents === null ? null : '2026-01-01T00:00:00.000Z'}])
    if (contents !== null) {
        await saveArchived(layout, id, new Set(contents.map(hashOf)))
    }
}

describe('what is said of archives', () => {
    const HERE_ONLY = 'its library is the only copy that is known of here'
    const CONFIRMED = 'An archive said at the last sync that it has the audio of all of them too.'
    beforeEach(() => inOld({'kick.wav': 'kick', 'sub.wav': 'sub'}))

    it('no archive: that none is known', async () => {
        expect(await preview()).toContain('No archive is known, so no other machine is sure to keep this audio.')
        await know(false, null)
        expect(await preview()).toContain('No archive is known')
    })

    it('an archive that was never synced has confirmed nothing', async () => {
        await know(true, null)
        const out = await preview()
        expect(out).toContain('No archive has confirmed the audio of 2 files of these yet; run: sample-library sync')
        expect(out).not.toContain(CONFIRMED)
    })

    it('an archive that has confirmed all', async () => {
        await know(true, ['kick', 'sub'])
        expect(await preview()).toContain(CONFIRMED)
    })

    it('this machine is the only archive: that is told, no second copy is claimed, and no sync is advised', async () => {
        await lab.ok('machine', '--archive')
        for (const isKnown of [false, true]) {
            if (isKnown) {
                await know(false, null)
            }
            const out = await preview()
            expect(out).toContain(ALL_HERE())
            expect(out).toContain(`This machine is the archive, so ${HERE_ONLY}.`)
            expect(out).not.toMatch(/has confirmed|archive said|sample-library sync/)
        }
        inOld({'new.wav': 'new'})
        const lacking = await preview()
        expect(lacking).toMatch(/This machine is the archive.*only copy that is known of here.*import/)
        expect(lacking).not.toMatch(/has confirmed|archive said|sample-library sync/)
    })

    it('this machine is an archive, and another one has confirmed all', async () => {
        await lab.ok('machine', '--archive')
        await know(true, ['kick', 'sub'])
        const out = await preview()
        expect(out).toContain('This machine is an archive, and another archive said at the last sync that it has the audio of all of them too.')
        expect(out).not.toContain('only copy')
    })

    it.each([['some', ['kick'], '1 file'], ['nothing', [], '2 files'], ['nothing, as it was never synced', null, '2 files']])(
        'this machine is an archive, and another one has confirmed %s', async (_, contents, count) => {
            await lab.ok('machine', '--archive')
            await know(true, contents)
            const out = await preview()
            expect(out).toContain(ALL_HERE())
            expect(out).toMatch(new RegExp(`This machine is an archive.*No other archive has confirmed the audio of ${count} of these.*run: sample-library sync`))
            expect(out).not.toMatch(/another archive said|all of them too/)
        })
})

it('counts a file that is both unusable and not held once, in every number', async () => {
    inOld({'new.wav': 'new', 'kick.wav/below.wav': 'below'})
    const out = await preview()
    expect(out).toContain('1 file not taken in yet: 1 without a sound stored copy here, 1 not in the history')
    expect(out).toContain('1 file or folder that cannot be taken in, as listed')
})

it('an older copy without files is never said to be all here, and a disk may not be connected', async () => {
    const NONE = `No files were found in ${old}. If it is on another disk, that may not be connected.`
    for (const archive of [false, true]) {
        if (archive) {
            await lab.ok('machine', '--archive')
        }
        const out = await preview()
        expect(out).toContain(NONE)
        expect(out).not.toMatch(/every file|rchive/)
    }
    const {code, out} = await lab.cli('import', old)
    expect([code, out]).toEqual([4, expect.stringContaining('Nothing was changed.')])
    expect(out).toContain(NONE)
    expect(out).not.toMatch(/every file/i)
})

it('if the comparison fails after the change was recorded, says that the import is done, and ends with 4', async () => {
    inOld({'new.wav': 'new'})
    const {peers} = layoutFor(lab.folder)
    const deps = depsWith({onStep: step => step === 'state-saved' ? fs.writeFileSync(peers, 'no list') : undefined})
    const {code, out, err} = await run(['import', old], lab.env, {deps})
    expect([code, err]).toEqual([4, expect.not.stringContaining('may not be up to date')])
    expect(out).toContain('Done: change')
    expect(out).toContain('The import is recorded, and the library folder is up to date with it.')
    expect(out).toContain(`How ${old} stands now is not known`)
    expect(out).toContain(`sample-library import --dry-run ${old}`)
    expect(out).not.toContain(ALL_HERE())
    expect(lab.snapshot()['new.wav']).toBe('new')
})

describe('progress', () => {
    /** A clock that goes on by so many seconds each time it is read. */
    const ticking = (seconds: number) => {
        let time = Date.parse('2026-06-01T00:00:00Z')
        return depsWith({now: () => new Date(time += seconds * 1000)})
    }
    const told = (err: string): string[] => err.split('\n').filter(line => /^(Read|Checked) \d+ of \d+ /.test(line))
    beforeEach(() => inOld(Object.fromEntries(Array.from({length: 40}, (_, i) => [`${i}.wav`, `sound ${i}`]))))

    it('is told on stderr every few seconds on a terminal, and seldom elsewhere', async () => {
        const lines = async (seconds: number, isErrTerminal: boolean): Promise<readonly string[]> => {
            const {out, err} = await run(['import', old, '--dry-run'], lab.env, {deps: ticking(seconds), isErrTerminal})
            expect(told(out)).toEqual([])
            return told(err)
        }
        const often = await lines(1, true)
        expect(often.length).toBeGreaterThan(5)
        expect(often.length).toBeLessThan(20)
        expect(often[0]).toMatch(/^Read \d+ of 40 files of the older copy$/)
        expect(often.at(-1)).toMatch(/^Checked \d+ of 40 stored copies$/)
        const seldom = await lines(1, false)
        expect(seldom.length).toBeGreaterThan(0)
        expect(seldom.length).toBeLessThan(3)
        expect(await lines(0, true)).toEqual([])
    })

    it('is not told with --json', async () => {
        const {out, err} = await run(['import', old, '--dry-run', '--json'], lab.env, {deps: ticking(100), isErrTerminal: true})
        expect(told(err)).toEqual([])
        expect(JSON.parse(out)).toMatchObject({comparison: {files: 40}})
    })
})

it('the real program sees that a file changes while it reads the others', async () => {
    const main = await compiledCli()
    const big = path.join(lab.root, 'big.wav')
    // Takes no space, but time to read.
    fs.closeSync(fs.openSync(big, 'w'))
    fs.truncateSync(big, 1024 ** 3)
    fs.utimesSync(big, 1, 1)
    await lab.ok('add', big)
    fs.renameSync(big, path.join(old, 'big.wav'))
    inOld({'kick.wav': 'kick'})
    const kick = path.join(old, 'kick.wav')

    /** Compares while the file changes all the time. The content stays, so that only the change itself can tell. */
    async function compareMeanwhile() {
        const child = spawn(process.execPath, [main, 'import', old, '--dry-run', '--json'], {env: {...process.env, ...lab.env}, cwd: lab.root})
        let out = ''
        child.stdout.on('data', chunk => out += chunk)
        let mode = 0o600
        const changing = setInterval(() => fs.chmodSync(kick, mode ^= 0o040), 10)
        try {
            expect(await new Promise(resolve => child.on('close', resolve))).toBe(0)
        } finally {
            clearInterval(changing)
        }
        return JSON.parse(out).comparison
    }

    // A change can also come just while that file is read, which makes it unusable. That is right too, but not what this is about.
    let found = await compareMeanwhile()
    for (let more = 20; more > 0 && found.unusable.length > 0; more--) {
        expect(found).toMatchObject({unusable: ['kick.wav'], changed: [], allHeld: false})
        found = await compareMeanwhile()
    }
    expect(found).toMatchObject({files: 2, same: 2, notHeld: [], unusable: [], changed: ['kick.wav'], allHeld: false})
    expect(await preview()).toContain(ALL_HERE())
}, 400_000)
