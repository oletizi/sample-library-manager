/** Every command that status prints about conflicts is run as it is printed, and must settle the conflict it is about. */
import fs from "node:fs"
import path from "node:path"
import {Conflict, Operation} from "@/manager/types"
import {carryOut, createLibraryLab, LibraryLab} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {createTwin, edit, inHashOrder, pull} from "../manager/twin-lab"
import {cliOn, conflictsOf, Printed, printedIn, runEveryChoice, wordsOf} from "./printed-commands"

// Each makes many changes on several machines, which takes up to 10 s on an idle computer.
jest.setTimeout(120_000)

// Its files are not flushed, which takes most of the time and shows nothing where no power is cut.
jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

const FILES = {'Drums/kick.wav': 'kick', 's.wav': 's', 'Bass/sub.wav': 'sub', 'Bass/low.wav': 'low'}
const KICK = 'Drums/kick.wav'
const [FIRST, SECOND, THIRD] = inHashOrder('version one', 'version two', 'version three')

let ours: LibraryLab
let theirs: LibraryLab
let labs: LibraryLab[]

beforeEach(async () => {
    ours = createLibraryLab()
    labs = [ours]
    await ours.init(FILES)
    theirs = twinOf(ours)
})
afterEach(() => labs.forEach(lab => lab.cleanUp()))

function twinOf(lab: LibraryLab): LibraryLab {
    const twin = createTwin(lab)
    labs.push(twin)
    return twin
}

const doOn = async (lab: LibraryLab, operation: Operation): Promise<unknown> => carryOut(await lab.open(), operation)
const move = (lab: LibraryLab, from: string, to: string): Promise<unknown> => doOn(lab, {kind: 'move', from, to})
const add = (lab: LibraryLab, name: string, content: string, into = ''): Promise<unknown> =>
    doOn(lab, {kind: 'add', sources: [lab.writeOutside(name, content)], into})

async function exchange(): Promise<void> {
    await pull(ours, theirs)
    await pull(theirs, ours)
}

const runAll = (): Promise<readonly Printed[]> => runEveryChoice(ours)
const about = (printed: readonly Printed[], kind: Conflict['kind']): readonly Printed[] => printed.filter(each => each.kind === kind)
const labelsOf = (printed: readonly Printed[]): string => printed.map(({label}) => label).join('\n')

it('each kind of conflict', async () => {
    await edit(ours, KICK, FIRST)
    await edit(theirs, KICK, SECOND)
    await move(ours, 's.wav', 'a.wav')
    await move(theirs, 's.wav', 'b.wav')
    for (const [lab, content] of [[ours, 'of us'], [theirs, 'of them']] as const) {
        await add(lab, 'new.wav', content)
        await add(lab, 'same.wav', 'alike')
    }
    await doOn(ours, {kind: 'delete', path: 'Bass/sub.wav'})
    await edit(theirs, 'Bass/sub.wav', 'sub 2')
    await exchange()
    expect(await conflictsOf(ours)).toHaveLength(5)
    const printed = await runAll()
    expect(about(printed, 'moved-twice').map(({commands}) => commands)).toContainEqual(["mv a.wav b.wav"])
})

it('one conflict that two machines settled differently', async () => {
    await edit(ours, KICK, FIRST)
    await edit(theirs, KICK, SECOND)
    await exchange()
    await doOn(ours, {kind: 'resolve', path: ''})
    // As status says, to use the other version.
    for (const command of printedIn((await cliOn(theirs, 'status')).out).find(({commands}) => commands.length > 1)?.commands ?? []) {
        expect((await cliOn(theirs, ...wordsOf(command, 0))).code).toBe(0)
    }
    await exchange()
    expect((await conflictsOf(ours)).map(({kind}) => kind).sort()).toEqual(['edited-and-deleted', 'moved-twice'])
    expect(labelsOf(about(await runAll(), 'moved-twice'))).toContain(`${KICK}, where another sample is`)
})

it('three versions of one sample, each named', async () => {
    const third = twinOf(ours)
    await edit(ours, KICK, FIRST)
    await edit(theirs, KICK, SECOND)
    await edit(third, KICK, THIRD)
    await pull(ours, theirs)
    await pull(ours, third)
    const labels = labelsOf(await runAll()).split('\n')
    expect(labels).toHaveLength(5)
    expect(new Set(labels).size).toBe(5)
})

it('a sample with several conflicts: resolve is said to list all that it accepts, without a number', async () => {
    await edit(ours, 's.wav', FIRST)
    await edit(theirs, 's.wav', SECOND)
    await move(ours, 's.wav', 'a.wav')
    await move(theirs, 's.wav', 'b.wav')
    await exchange()
    expect(await conflictsOf(ours)).toHaveLength(2)
    const resolves = (await runAll()).filter(({commands}) => commands[0].startsWith('resolve'))
    expect(resolves).toHaveLength(2)
    resolves.forEach(({label}) => expect(label).not.toMatch(/\d/))
    const {out} = await cliOn(ours, 'status')
    expect(out).toContain('It lists all that it accepts, and asks first if there are several')
})

describe('a sample moved to two places, of which the other is', () => {
    async function moved(one: string, other: string): Promise<void> {
        await move(ours, 's.wav', one)
        await move(theirs, 's.wav', other)
    }

    it('taken by another sample', async () => {
        await moved('a.wav', 'b.wav')
        await add(ours, 'b.wav', 'another')
        await exchange()
        // One of the two at b.wav is there, and the moved sample is at a.wav.
        expect(await conflictsOf(ours)).toEqual([{kind: 'moved-twice', path: 'a.wav', others: ['b.wav']}])
        expect((await runAll()).map(({commands}) => commands)).toEqual([
            ['resolve a.wav'], ['mv a.wav <new path>'], ['mv b.wav <new path>', 'mv a.wav b.wav'], ['rm b.wav', 'mv a.wav b.wav'],
        ])
    })

    it('below a sample', async () => {
        await moved('A.wav', 'Pad/s.wav')
        await add(ours, 'Pad', 'another')
        await exchange()
        expect(labelsOf(await runAll())).toContain('Pad/s.wav, as Pad is a sample and not a folder')
    })

    it('a folder with samples', async () => {
        await moved('a.wav', 'b')
        await add(ours, 'x.wav', 'another', 'b')
        await exchange()
        expect(labelsOf(await runAll())).toContain('b, which is a folder with samples')
    })

    it('inside the first', async () => {
        await moved('Pad', 'Pad/kick.wav')
        await exchange()
        const printed = await runAll()
        expect(labelsOf(printed)).toContain('one of the two places is inside the other')
    })

    it('an empty folder', async () => {
        await moved('a.wav', 'b')
        await exchange()
        fs.mkdirSync(path.join(ours.folder, 'b'))
        const printed = await runAll()
        expect(labelsOf(printed)).toContain('b, where a folder is')
        expect(printed.flatMap(({commands}) => commands)).not.toContain('mv a.wav b')
        // Without the folder it can go there, as is said.
        fs.rmdirSync(path.join(ours.folder, 'b'))
        expect((await runAll()).map(({commands}) => commands)).toContainEqual(['mv a.wav b'])
    })

    it('taken by a file that is not recorded', async () => {
        await moved('a.wav', 'b.wav')
        await exchange()
        ours.write('b.wav', 'mine')
        expect(labelsOf(await runAll())).toContain('b.wav, where a file is that is not recorded')
    })

    it('the same but for the letter case', async () => {
        await moved('A.wav', 'a.wav')
        await exchange()
        expect((await runAll()).map(({commands}) => commands)).toContainEqual(['mv A.wav a.wav'])
    })
})

describe('a folder is on the disk where a sample should be, whose file is gone', () => {
    const inside = (name: string, ...parts: string[]): string => path.join(ours.folder, name, ...parts)
    /** What a command may end with: 4 as the missing file cannot be put back where the folder is. One that is refused ends with 1. */
    const DONE = [0, 4]
    /** What the folder holds. */
    const FOLDERS: readonly (readonly [string, (name: string) => unknown])[] = [
        ['nothing', name => fs.mkdirSync(inside(name))],
        ['only empty folders', name => fs.mkdirSync(inside(name, 'Deep/Deeper'), {recursive: true})],
        ['a file of another program', name => ours.write(`${name}/x.asd`, 'warp')],
        ['a file of the owner\'s', name => ours.write(`${name}/mine.wav`, 'mine')],
    ]
    const commandsOf = (printed: readonly Printed[]): readonly (readonly string[])[] => printed.map(({commands}) => commands)

    it.each(FOLDERS)('it was edited twice, and the folder holds %s: nothing is deleted for a move that is refused', async (_, make) => {
        await move(ours, 's.wav', 'Hats')
        await pull(theirs, ours)
        await edit(ours, 'Hats', FIRST)
        await edit(theirs, 'Hats', SECOND)
        await exchange()
        const copy = `Hats (conflict ${hashOf(SECOND).slice(0, 8)})`
        const asUsual = [['resolve Hats'], [`rm '${copy}'`], ['rm Hats', `mv '${copy}' Hats`]]
        expect(commandsOf(await runAll())).toEqual(asUsual)
        ours.remove('Hats')
        // Its file being gone is no obstacle by itself.
        expect(commandsOf(await runAll())).toEqual(asUsual)
        make('Hats')
        const printed = await runEveryChoice(ours, DONE)
        expect(commandsOf(printed)).toEqual([...asUsual.slice(0, 2), ['rm Hats', `mv '${copy}' <new path>`]])
        expect(printed[2].label).toContain(`${copy} cannot go to Hats, where a f`)
    })

    it.each(FOLDERS)('another sample moved to both places, and the folder holds %s: only a new place is offered', async (_, make) => {
        await move(ours, 's.wav', 'p')
        await move(theirs, 's.wav', 'q')
        await add(ours, 'q', 'another')
        await exchange()
        const asUsual = [['resolve p'], ['mv p <new path>'], ['mv q <new path>', 'mv p q'], ['rm q', 'mv p q']]
        expect(commandsOf(await runAll())).toEqual(asUsual)
        ours.remove('q')
        expect(commandsOf(await runAll())).toEqual(asUsual)
        make('q')
        const printed = await runEveryChoice(ours, DONE)
        expect(commandsOf(printed)).toEqual(asUsual.slice(0, 2))
        expect(printed[1].label).toContain('it cannot go to q, where')
    })
})

describe('with an edit that is not recorded, status says to record it before anything that it is in the way of', () => {
    /** Runs what says so, after which the rest works too. */
    async function recordFirst(file: string): Promise<void> {
        const before = printedIn((await cliOn(ours, 'status')).out)
        const records = before.filter(({commands}) => commands[0].startsWith('record'))
        expect(records.map(({commands}) => commands)).toEqual([[`record ${file}`]])
        expect(records[0].label).toContain('is not recorded')
        for (const {label, commands} of before.filter(each => !records.includes(each))) {
            const copy = twinOf(ours)
            for (const [n, command] of commands.entries()) {
                expect({label, command, code: (await cliOn(copy, ...wordsOf(command, n))).code}).toEqual({label, command, code: 0})
            }
        }
        expect((await cliOn(ours, ...wordsOf(records[0].commands[0], 0))).code).toBe(0)
        await runAll()
    }

    it('of the sample itself', async () => {
        await edit(ours, KICK, FIRST)
        await edit(theirs, KICK, SECOND)
        await exchange()
        ours.write(KICK, 'mine')
        await recordFirst(KICK)
    })

    it('of the sample that is where it could go', async () => {
        await move(ours, 's.wav', 'a.wav')
        await move(theirs, 's.wav', 'b.wav')
        await add(ours, 'b.wav', 'another')
        await exchange()
        ours.write('b.wav', 'mine')
        await recordFirst('b.wav')
    })
})
