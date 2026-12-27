/** Every command that status prints about conflicts is run as it is printed, and must settle the conflict it is about. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {Conflict, Operation} from "@/manager/types"
import {carryOut, createLibraryLab, LibraryLab} from "../manager/library-lab"
import {createTwin, edit, inHashOrder, pull} from "../manager/twin-lab"
import {Ran, run} from "./cli-lab"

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

function cliOn(lab: LibraryLab, ...argv: string[]): Promise<Ran> {
    const config = path.join(lab.root, 'config.json')
    fs.writeFileSync(config, JSON.stringify({version: 1, folder: lab.folder}))
    return run(argv, {SAMPLE_LIBRARY_CONFIG: config, HOME: lab.root}, {answer: true})
}

const doOn = async (lab: LibraryLab, operation: Operation): Promise<unknown> => carryOut(await lab.open(), operation)
const move = (lab: LibraryLab, from: string, to: string): Promise<unknown> => doOn(lab, {kind: 'move', from, to})
const add = (lab: LibraryLab, name: string, content: string, into = ''): Promise<unknown> =>
    doOn(lab, {kind: 'add', sources: [lab.writeOutside(name, content)], into})
const conflictsOf = async (lab: LibraryLab): Promise<readonly Conflict[]> => (await (await lab.open()).status()).conflicts

async function exchange(): Promise<void> {
    await pull(ours, theirs)
    await pull(theirs, ours)
}

interface Printed {
    readonly kind: Conflict['kind']
    readonly label: string
    /** One after another. */
    readonly commands: readonly string[]
}

const TITLES: Record<string, Conflict['kind']> = {
    'Edited twice': 'edited-twice', 'Moved twice': 'moved-twice', 'Same name': 'name-taken', 'Same sample': 'same-sample',
    'Edited or settled on one machine and deleted on another': 'edited-and-deleted',
}

function printedIn(out: string): readonly Printed[] {
    const found: {kind: Conflict['kind']; label: string; commands: string[]}[] = []
    let kind: Conflict['kind'] | undefined
    for (const line of out.split('\n')) {
        kind = TITLES[/^([A-Z][a-z ]+):/.exec(line)?.[1] ?? ''] ?? kind
        const [, label, command] = /^ {6}(.*): sample-library (.*)$/.exec(line) ?? []
        if (command === undefined || kind === undefined) {
            continue
        }
        if (label.trim() === 'and then') {
            found[found.length - 1].commands.push(command)
        } else {
            found.push({kind, label, commands: [command]})
        }
    }
    return found
}

/** The words that a shell makes of it, with a path of the owner's own where the command leaves that open. */
function wordsOf(command: string, count: number): string[] {
    const typed = command.replace('<new path>', `'My own/${count}.wav'`)
    return execFileSync('sh', ['-c', `printf '%s\\0' ${typed}`], {encoding: 'utf8'}).split('\0').slice(0, -1)
}

/** Runs every choice on a copy of the library, and returns them. */
async function runAll(): Promise<readonly Printed[]> {
    const {out} = await cliOn(ours, 'status')
    const before = await conflictsOf(ours)
    const printed = printedIn(out)
    expect(new Set(printed.map(({kind}) => kind))).toEqual(new Set(before.map(({kind}) => kind)))
    for (const {kind, label, commands} of printed) {
        const copy = twinOf(ours)
        for (const [n, command] of commands.entries()) {
            const {code, err} = await cliOn(copy, ...wordsOf(command, n))
            expect({label, command, code, err}).toEqual({label, command, code: 0, err: ''})
        }
        const count = (conflicts: readonly Conflict[]): number => conflicts.filter(conflict => conflict.kind === kind).length
        expect({label, isGone: count(await conflictsOf(copy)) < count(before)}).toEqual({label, isGone: true})
    }
    return printed
}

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
