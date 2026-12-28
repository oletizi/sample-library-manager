/** `import` on the command line: what it says, what it asks, and the words that it prints. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {depsWith} from "../manager/library-lab"
import {damage, forget} from "../manager/import-lab"
import {CliLab, createCliLab, run} from "./cli-lab"

let lab: CliLab
let old: string
beforeEach(async () => {
    lab = createCliLab()
    old = path.join(lab.root, 'old')
    fs.mkdirSync(old)
    await lab.init({'New/kick.wav': 'kick', 'New/snare.wav': 'snare', 'sub.wav': 'sub'})
})
afterEach(() => lab.cleanUp())

const inOld = (files: Record<string, string>): void => Object.entries(files).forEach(([name, content]) => void lab.write(path.join('old', name), content))
const logged = async (): Promise<number> => JSON.parse(await lab.ok('log', '--json')).length
const dataOf = (): {data: string} => ({data: `${lab.folder}.library-data`})
const ALL_HERE = () => `The audio of every file in ${old} is in this machine's library.`

/** The words that are printed after a text, as a shell takes them apart. */
function wordsAfter(out: string, text: string): string[] {
    const lines = out.split('\n').filter(line => line.includes(text))
    expect(lines).toHaveLength(1)
    const typed = lines[0].slice(lines[0].indexOf(text) + text.length)
    return execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${typed}`], {encoding: 'utf8'}).trimEnd().split('\n')
}

it('tells what becomes of each file, does it, and tells how the older copy stands before and after', async () => {
    inOld({'sub.wav': 'sub', 'New/kick.wav': 'other', 'hat.wav': 'hat', 'Old/snare.wav': 'snare'})
    fs.symlinkSync('hat.wav', path.join(old, 'link'))
    const {code, out, err} = await lab.cli('import', old, '--moved', 'Old')
    for (const text of [`4 files read in ${old}`, 'In the library already: 1', 'to be added (1):\n  hat.wav',
        'New/kick.wav as New/kick (other version).wav', 'New/snare.wav -> Old/snare.wav', 'below what is a file in the library (1):\n  link',
        '2 files not taken in yet: 2 without a sound stored copy here, 2 not in the history', 'Done: change', '3 samples.', 'No archive is known']) {
        expect(out).toContain(text)
    }
    expect(err).toContain('can take a long time')
    // One file could not be taken in, so it does not end as if all were well.
    expect([code, out.includes(ALL_HERE())]).toEqual([4, false])
    expect(lab.snapshot()).toEqual({
        'New/kick.wav': 'kick', 'New/kick (other version).wav': 'other', 'Old/snare.wav': 'snare', 'hat.wav': 'hat', 'sub.wav': 'sub'})

    fs.unlinkSync(path.join(old, 'link'))
    const again = await run(['import', 'old', '--dry-run'], lab.env, {cwd: lab.root})
    expect([again.code, again.out]).toEqual([0, expect.stringContaining(ALL_HERE())])
    expect(again.out).not.toMatch(/delete|remove|retire/i)
    expect(await logged()).toBe(3)
})

it('--dry-run changes nothing, and with --json gives the plan', async () => {
    inOld({'hat.wav': 'hat', 'Old/kick.wav': 'kick'})
    const before = await logged()
    const {code, out} = await lab.cli('import', old, '--dry-run', '--json')
    expect(code).toBe(0)
    expect(JSON.parse(out)).toMatchObject({
        comparison: {added: ['hat.wav'], elsewhere: [{folder: 'Old', choice: null, files: [{path: 'Old/kick.wav', at: ['New/kick.wav'], noMove: null}]}]},
        later: {placed: [], broughtBack: []},
    })
    expect([await logged(), lab.snapshot()['hat.wav']]).toEqual([before, undefined])
})

describe('a choice that is still to be made', () => {
    it('ends with 3 and changes nothing, also with --yes, and prints words for each folder that go through', async () => {
        inOld({'Old/kick.wav': 'kick', "It's a $HOME/snare.wav": 'snare', '-x/sub.wav': 'sub', 'hat.wav': 'hat'})
        const {code, out, err} = await lab.cli('import', old, '--yes')
        expect(code).toBe(3)
        for (const folder of ['Old', "It's a $HOME", '-x']) {
            expect(err).toContain(JSON.stringify(folder))
            expect(out).toContain(`  ${folder}: 1 file, such as ${folder}/`)
        }
        expect(await logged()).toBe(2)

        const words = out.split('\n').filter(line => line.includes('to where these files are: '))
        expect(words).toHaveLength(3)
        const typed = words.flatMap(line => wordsAfter(line, 'to where these files are: '))
        await lab.ok('import', old, ...typed)
        expect(lab.snapshot()).toEqual({'Old/kick.wav': 'kick', "It's a $HOME/snare.wav": 'snare', '-x/sub.wav': 'sub', 'hat.wav': 'hat'})
    })

    /** One sound twice in a folder, that the library has once, and a file whose place is taken. */
    const FOLDER = `My "best" & Jo's`
    const leftOver = (): void => inOld({[`${FOLDER}/a.wav`]: 'kick', [`${FOLDER}/b.wav`]: 'kick', [`${FOLDER}/c.wav`]: 'snare'})

    it.each([
        ['and add the rest as copies: ', {[`${FOLDER}/a.wav`]: 'kick', [`${FOLDER}/b.wav`]: 'kick', [`${FOLDER}/c.wav`]: 'snare', 'sub.wav': 'sub'}],
        ['and leave the rest: ', {[`${FOLDER}/a.wav`]: 'kick', [`${FOLDER}/c.wav`]: 'snare', 'sub.wav': 'sub'}],
    ])('files left over by --moved are told of with the reason, and the words that keep it, "%s", go through', async (text, wanted) => {
        leftOver()
        const {code, out} = await lab.cli('import', old, '--moved', FOLDER)
        expect(code).toBe(3)
        expect(out).toContain(`  ${FOLDER}: 1 file left over, such as ${FOLDER}/b.wav (in the library at New/kick.wav, but no sample with that audio is left to move)`)
        const words = wordsAfter(out, text)
        expect(words.slice(0, 2)).toEqual(['--moved', FOLDER])
        expect((await lab.cli('import', old, ...words)).code).toBe(0)
        expect(lab.snapshot()).toEqual(wanted)
    })

    it('the order of the options makes no difference', async () => {
        leftOver()
        const compared = async (...words: string[]) => JSON.parse(await lab.ok('import', old, ...words, '--dry-run', '--json')).comparison
        const one = await compared('--moved', FOLDER, '--copies', FOLDER)
        const other = await compared('--copies', FOLDER, '--moved', FOLDER)
        expect(one).toEqual(other)
        expect(one.elsewhere).toMatchObject([{choice: 'moved', files: [{}, {}]}, {choice: 'copies', files: [{}]}])
    })

    it('a folder in which no sample can move is not offered --moved, and one in which some can is offered it with another', async () => {
        inOld({'sub.wav': 'kick', 'Old/a.wav': 'snare', 'Old/b.wav': 'snare'})
        const {out} = await lab.cli('import', old, '--dry-run')
        const [top, below] = [out.slice(out.indexOf('  . (the top')), out.slice(out.indexOf('  Old: '))].map(text => text.split('\n').slice(1, 5).join('\n'))
        expect(top.split('\n').slice(0, 2)).toEqual(['    add them as copies: --copies .', '    leave the library as it is: --leave .'])
        expect(out).toContain('something else is at the path that it has here')
        expect(below).toContain('--moved Old --copies Old')
        expect(below).not.toMatch(/--moved Old$/m)
    })
})

describe('wrong use', () => {
    it.each([
        [['--moved', 'Nowhere'], 'Nowhere'], [['--copies', 'Old/kick.wav'], 'Old/kick.wav'], [['--leave', '../New'], '../New'],
        [['--copies', 'Old', '--leave', 'Old'], 'Old'], [['--leave', 'Old', '--moved', 'Old', '--copies', 'OLD/'], 'Old'], [['--moved='], '--moved'],
    ])('%j ends with 2 and names the folder', async (words, named) => {
        inOld({'Old/kick.wav': 'kick'})
        const {code, err} = await lab.cli('import', old, ...words)
        expect([code, err.toLowerCase()]).toEqual([2, expect.stringContaining(named.toLowerCase())])
        expect(await logged()).toBe(2)
    })

    it('a folder with nothing to choose is accepted, and the choices belong to import alone', async () => {
        inOld({'Hats/hat.wav': 'hat'})
        await lab.ok('import', old, '--moved', 'Hats', '--moved', './Hats/', '--leave', '.')
        expect(lab.snapshot()['Hats/hat.wav']).toBe('hat')
        expect((await lab.cli('ls', '--moved', 'Hats')).code).toBe(2)
    })
})

it('asks before a large import, as other commands do', async () => {
    inOld(Object.fromEntries(Array.from({length: 101}, (_, i) => [`${i}.wav`, `sound ${i}`])))
    const refused = await lab.cli('import', old)
    expect([refused.code, refused.err]).toEqual([3, expect.stringContaining('This affects 101 samples. Nothing was changed.')])
    const declined = await run(['import', old], lab.env, {answer: false})
    expect([declined.code, declined.questions]).toEqual([3, ['This affects 101 samples. Continue?']])
    expect(await logged()).toBe(2)
    expect((await run(['import', old], lab.env, {answer: true})).code).toBe(0)
    expect(await logged()).toBe(3)
})

describe('an import that only stores audio', () => {
    beforeEach(() => {
        inOld({'New/kick.wav': 'kick', 'sub.wav': 'sub'})
        forget(dataOf(), 'kick')
    })

    it('says that nothing was recorded, and does not speak of files that are where they belong', async () => {
        const {code, out} = await lab.cli('import', old)
        expect([code, out]).toEqual([0, expect.stringContaining('Nothing was recorded. The audio of 1 file was stored.')])
        expect(out).toContain(ALL_HERE())
        expect(out).not.toContain('library folder by hand')
        expect(await logged()).toBe(2)
    })

    it('one that was damaged on the way ends with 4, and does not say that all is here', async () => {
        const {code, out} = await run(['import', old], lab.env, {deps: depsWith({onStep: step => step === 'stored' ? damage(dataOf(), 'sub') : undefined})})
        expect([code, out.split('\n').includes(ALL_HERE())]).toEqual([4, false])
        expect(out).toContain('1 file not taken in yet: 1 without a sound stored copy here, 0 not in the history')
    })
})

it('if the older copy is gone at the end, the change is told of, the closing statement is not made, and it ends with 4', async () => {
    inOld({'hat.wav': 'hat'})
    const deps = depsWith({onStep: step => step === 'committed' ? fs.renameSync(old, `${old} away`) : undefined})
    const {code, out} = await run(['import', old], lab.env, {deps})
    expect(code).toBe(4)
    expect(out).toContain('Done: change')
    expect(out).toContain(`How ${old} stands now is not known`)
    expect(out).toContain(`sample-library import --dry-run ${old}`)
    expect(out).not.toContain(ALL_HERE())
})

it('an archive counts only what it has read, and not what has the right name', async () => {
    inOld({'sub.wav': 'sub', 'New/kick.wav': 'kick'})
    await lab.ok('machine', '--archive')
    expect(await lab.ok('import', old, '--dry-run')).toContain('An archive has confirmed that it has the audio of all of them too.')
    damage(dataOf(), 'kick')
    expect(await lab.ok('import', old, '--dry-run')).toContain('No archive has confirmed the audio of 1 file of these yet; run: sample-library sync')
})
