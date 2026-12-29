/** What status prints about samples whose names other programs use for files of their own, as another machine can record them, is run. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {LibraryPath} from "@/manager/types"
import {carryOut, createLibraryLab, LibraryLab, listed} from "../manager/library-lab"
import {recordAs} from "../manager/skipped-lab"
import {copyName, createTwin, edit, expectBoth, inHashOrder, pull} from "../manager/twin-lab"
import {cliOn, conflictsOf, Printed, printedIn, runEveryChoice} from "./printed-commands"

jest.setTimeout(120_000)

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

const FILES = {'kick.wav': 'kick', 'pad.wav': 'pad'}
const [FIRST, SECOND] = inHashOrder('version one', 'version two')

let ours: LibraryLab
let theirs: LibraryLab
beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
})
afterEach(() => [ours, theirs].forEach(lab => lab.cleanUp()))

/** The sample is there on this machine, in the journal and in the folder. */
async function put(lab: LibraryLab, to: LibraryPath): Promise<void> {
    await recordAs(lab, 'kick.wav', to)
    await (await lab.open()).finishPending()
}

async function exchange(): Promise<void> {
    await pull(ours, theirs)
    await pull(theirs, ours)
}

const commandsOf = (printed: readonly Printed[]): readonly (readonly string[])[] => printed.map(({commands}) => commands)

describe('edited twice', () => {
    async function editBoth(name: LibraryPath): Promise<string> {
        await put(ours, name)
        await pull(theirs, ours)
        await edit(ours, name, FIRST)
        await edit(theirs, name, SECOND)
        await exchange()
        expect(await conflictsOf(ours)).toMatchObject([{kind: 'edited-twice', path: name}])
        return copyName(name, SECOND)
    }

    it.each(['Drums/kick.asd', 'Drums/._kick.wav', 'Drums/PAResources/kick.wav'])('%s: its other version can be put in its place', async name => {
        const copy = await editBoth(name)
        const [keep, drop, replace] = commandsOf(await runEveryChoice(ours))
        expect([keep, drop]).toEqual([[`resolve ${name}`], [`rm '${copy}'`]])
        expect(replace).toEqual([`rm ${name}`, `mv '${copy}' ${name}`])
    })

    it.each(['Drums/desktop.ini', 'Drums/Thumbs.db'])('%s: its other version has a name like any other, and is only offered another place', async name => {
        const copy = await editBoth(name)
        const printed = await runEveryChoice(ours)
        expect(commandsOf(printed)).toEqual([[`resolve ${name}`], [`rm '${copy}'`], [`rm ${name}`, `mv '${copy}' <new path>`]])
        expect(printed[2].label).toContain(`${copy} cannot go to ${name}, a name that other programs give to files of their own`)
    })

    it('and a file of the owner\'s is at the name: nothing is deleted for a move that would be refused', async () => {
        const name = 'Drums/kick.asd'
        await recordAs(theirs, 'kick.wav', name)
        await (await theirs.open()).finishPending()
        const third = createTwin(theirs)
        try {
            await edit(theirs, name, FIRST)
            await edit(third, name, SECOND)
            await pull(theirs, third)
        } finally {
            third.cleanUp()
        }
        ours.write(name, 'of the owner')
        await pull(ours, theirs)
        expect(await conflictsOf(ours)).toMatchObject([{kind: 'edited-twice', path: name}])
        expect(commandsOf(await runEveryChoice(ours, [0, 4]))).not.toContainEqual([`rm ${name}`, `mv '${copyName(name, SECOND)}' ${name}`])
        expect(ours.read(name)).toBe('of the owner')
    })
})

describe('moved twice', () => {
    /** Whichever place is used, status is asked for the way to the other. */
    async function moveBoth(one: LibraryPath, other: LibraryPath): Promise<{at: LibraryPath; to: LibraryPath}> {
        await put(ours, one)
        await put(theirs, other)
        await exchange()
        const [conflict] = await conflictsOf(ours)
        if (conflict.kind !== 'moved-twice') {
            throw new Error(`It is ${conflict.kind}`)
        }
        return {at: conflict.path, to: conflict.others[0]}
    }

    it('to two names on the list: it can go to the other', async () => {
        const {at, to} = await moveBoth('x/kick.asd', 'y/kick.asd')
        expect(commandsOf(await runEveryChoice(ours))).toEqual([[`resolve ${at}`], [`mv ${at} ${to}`]])
    })

    it('and a skipped file of the owner\'s is at the other, or where that needs a folder: another place is offered', async () => {
        const {at, to} = await moveBoth('x.asd/kick.asd', 'y.asd/kick.asd')
        for (const inTheWay of [to, path.posix.dirname(to)]) {
            const file = path.join(ours.folder, inTheWay)
            fs.rmSync(file, {recursive: true, force: true})
            ours.write(inTheWay, 'of the owner')
            const printed = await runEveryChoice(ours)
            expect(commandsOf(printed)).toEqual([[`resolve ${at}`], [`mv ${at} <new path>`]])
            expect(printed[1].label).toContain('where a file of another program is in the way')
        }
    })

    const notRoot = process.getuid?.() === 0 ? it.skip : it
    notRoot('and the other is in a skipped folder that cannot be read: another place is offered', async () => {
        const {at, to} = await moveBoth('x/PAResources/kick.wav', 'y/PAResources/kick.wav')
        const folder = path.join(ours.folder, path.posix.dirname(to))
        fs.mkdirSync(folder, {recursive: true})
        for (const mode of [0, 0o300]) {
            fs.chmodSync(folder, mode)
            try {
                const {out} = await cliOn(ours, 'status')
                expect(out).not.toContain(`mv ${at} ${to}`)
                expect(out).toContain('a folder of one that cannot be read')
                expect(await cliOn(ours, 'mv', at, to)).toMatchObject({code: 1})
            } finally {
                fs.chmodSync(folder, 0o755)
            }
        }
        expect(commandsOf(await runEveryChoice(ours))).toEqual([[`resolve ${at}`], [`mv ${at} ${to}`]])
    })

    /** The other place is a folder with a sample of ours. */
    async function moveToFolder(): Promise<{at: LibraryPath; to: LibraryPath}> {
        const places = await moveBoth('p', 'q')
        await carryOut(await ours.open(), {kind: 'add', sources: [ours.writeOutside('x.wav', 'x')], into: `${places.to}/Deep`})
        return places
    }

    it.each(['Deep/x.wav.asd', 'Thumbs.db', 'Deep/PAResources/a.png', 'Ableton Project Info/a.cfg'])(
        'and the other is a folder with samples and with %s, which keeps it there: another place is offered', async left => {
            const {at, to} = await moveToFolder()
            ours.write(`${to}/${left}`, 'of another program')
            const printed = await runEveryChoice(ours)
            expect(commandsOf(printed)).toEqual([[`resolve ${at}`], [`mv ${at} <new path>`]])
            expect(printed[1].label).toContain(`${to}, which is a folder with samples, and stays there without them, as it holds other files`)
            expect(ours.read(`${to}/${left}`)).toBe('of another program')
        })

    it('and the other is a folder with samples and an empty or a closed skipped folder: another place is offered', async () => {
        const {at, to} = await moveToFolder()
        const folder = path.join(ours.folder, to, 'PAResources')
        fs.mkdirSync(folder)
        const wanted = [[`resolve ${at}`], [`mv ${at} <new path>`]]
        expect(commandsOf(await runEveryChoice(ours))).toEqual(wanted)
        ours.write(`${to}/PAResources/a.png`, 'art')
        fs.chmodSync(folder, 0)
        try {
            expect(commandsOf(printedIn((await cliOn(ours, 'status')).out))).toEqual(wanted)
        } finally {
            fs.chmodSync(folder, 0o755)
        }
    })

    it('and the other is a folder with nothing but samples and .DS_Store: it can be moved away', async () => {
        const {at, to} = await moveToFolder()
        ours.write(`${to}/.DS_Store`, 'finder')
        ours.write(`${to}/Deep/.DS_Store`, 'finder')
        expect(commandsOf(await runEveryChoice(ours))).toEqual([
            [`resolve ${at}`], [`mv ${at} <new path>`], [`mv ${to} <new path>`, `mv ${at} ${to}`],
        ])
    })

    it('and the other is a folder with nothing but skipped files: it is not said to remove that', async () => {
        const {at, to} = await moveBoth('p', 'q')
        ours.write(`${to}/x.asd`, 'warp')
        const printed = await runEveryChoice(ours)
        expect(commandsOf(printed)).toEqual([[`resolve ${at}`], [`mv ${at} <new path>`]])
        expect(printed[1].label).toContain('where a folder is that holds no samples, but other files')
        expect(printed[1].label).not.toContain('remove')
    })

    it('to a name on the list and another one: only a sample with such a name can get another', async () => {
        const seen = new Set<string>()
        for (const [one, other] of [['a.asd', 'z.wav'], ['z.asd', 'a.wav']]) {
            const labs = [ours, theirs]
            const {at, to} = await moveBoth(one, other)
            const printed = await runEveryChoice(ours)
            const isRefused = to.endsWith('.asd')
            expect(commandsOf(printed)).toEqual([[`resolve ${at}`], [`mv ${at} ${isRefused ? '<new path>' : to}`]])
            if (isRefused) {
                expect(printed[1].label).toContain(`it cannot go to ${to}, a name that other programs give to files of their own`)
            }
            seen.add(path.extname(to))
            labs.forEach(lab => lab.cleanUp())
            ours = createLibraryLab()
            await ours.init(FILES)
            theirs = createTwin(ours)
        }
        expect(seen).toEqual(new Set(['.asd', '.wav']))
    })
})

it('two samples with one such name, one deleted where the other machine edited it, and one that came twice: all that is offered works', async () => {
    await put(ours, 'Drums/a.asd')
    await recordAs(theirs, 'pad.wav', 'Drums/a.asd')
    await exchange()
    expect(await conflictsOf(ours)).toMatchObject([{kind: 'name-taken'}])
    expect(commandsOf(await runEveryChoice(ours))).toHaveLength(2)
    await carryOut(await ours.open(), {kind: 'resolve', path: ''})
    await pull(theirs, ours)
    await edit(ours, 'Drums/a.asd', 'edited')
    await carryOut(await theirs.open(), {kind: 'delete', path: 'Drums/a.asd'})
    for (const lab of [ours, theirs]) {
        await carryOut(await lab.open(), {kind: 'add', sources: [lab.writeOutside('same.wav', 'alike')], into: ''})
        await recordAs(lab, 'same.wav', 'PAResources/same.wav')
    }
    await exchange()
    expect((await conflictsOf(ours)).map(({kind}) => kind).sort()).toEqual(['edited-and-deleted', 'same-sample'])
    expect(commandsOf(await runEveryChoice(ours))).toHaveLength(3)
})

describe('a skipped file is where the library has a sample', () => {
    it.each<[string, LibraryPath, LibraryPath]>([
        ['at its path', 'Drums/kick.asd', 'Drums/kick.asd'], ['where it needs a folder', 'Drums/x.asd/kick.wav', 'Drums/x.asd'],
        ['in a folder that has its name', 'PAResources', 'PAResources/a.png'], ['in a skipped folder', 'PAResources/kick.wav', 'PAResources/kick.wav'],
    ])('%s: status says to move it elsewhere, and that puts the sample in its place', async (_, wanted, own) => {
        ours.write(own, 'of the owner')
        await put(theirs, wanted)
        await pull(ours, theirs)
        const {out} = await cliOn(ours, 'status')
        expect(out).toContain('Files that other programs left where the library has a sample')
        expect(out).not.toContain('sample-library record')
        const [move, then] = out.split('\n').map(line => line.trim()).filter(line => /^(?:mv -i|sample-library sync)/.test(line))

        // Recording it is of no use, and does not say otherwise.
        for (const [argv, code] of [[['record'], 4], [['record', path.join(ours.folder, own)], 1]] as const) {
            const ran = await cliOn(ours, ...argv)
            expect(ran.code).toBe(code)
            expect(ran.out + ran.err).toContain('move it elsewhere')
            expect(ran.out + ran.err).not.toMatch(/record it/)
        }

        const elsewhere = path.join(ours.root, 'elsewhere')
        fs.mkdirSync(elsewhere)
        execFileSync('/bin/sh', ['-c', move.replace('<a folder outside the library>', elsewhere)], {stdio: 'pipe'})
        expect(then).toBe('sample-library sync')
        // It ends with 4 only because no machine is connected.
        expect(await cliOn(ours, 'sync')).toMatchObject({code: 4, out: expect.stringMatching(/^Nothing was sent.*\n1 sample changed here\.$/)})
        expect(ours.read(wanted)).toBe('kick')
        expect((await cliOn(ours, 'status')).out).toContain('Nothing unrecorded.')
        const kept = path.join(elsewhere, own.startsWith(`${wanted}/`) ? own : path.basename(own))
        expect(fs.readFileSync(kept, 'utf8')).toBe('of the owner')
        await expectBoth([ours, theirs], {'pad.wav': 'pad', [wanted]: 'kick'})
    })

    it('or the next change does; a file of the owner\'s with another name is told of apart', async () => {
        ours.write('Drums/kick.asd', 'of the owner')
        ours.write('hat.wav', 'of the owner too')
        await put(theirs, 'Drums/kick.asd')
        await carryOut(await theirs.open(), {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: ''})
        await pull(ours, theirs)
        const {out} = await cliOn(ours, 'status')
        const [skipped, own] = [out.indexOf('Files that other programs left where'), out.indexOf('Files of yours where')]
        expect(own).toBeGreaterThan(-1)
        expect(skipped).toBeGreaterThan(own)
        expect(out.slice(own, skipped)).toContain('sample-library record')
        expect(out.slice(own, skipped)).not.toContain('kick.asd')
        expect(out.slice(skipped)).toContain('Drums/kick.asd')
        fs.renameSync(path.join(ours.folder, 'Drums/kick.asd'), path.join(ours.root, 'kick.asd'))
        // The other file is still in the way.
        expect(await cliOn(ours, 'mv', 'pad.wav', 'soft.wav')).toMatchObject({code: 4})
        expect(ours.read('Drums/kick.asd')).toBe('kick')
        expect(Object.keys(await listed(await ours.open())).sort()).toEqual(['Drums/kick.asd', 'hat.wav', 'soft.wav'])
    })
})
