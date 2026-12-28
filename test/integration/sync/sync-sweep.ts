/** Syncs that are killed or cut off at every step, each on machines of its own, and then done again. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {runner} from "../manager/library-lab"
import {gate, runAndKill} from "../manager/kill-switch"
import {copyName, edit, inHashOrder} from "../manager/twin-lab"
import {hashOf} from "../manager/sample-folder"
import {incomingOf} from "./audio-lab"
import {createMachineLab, LabMachine, MachineLab} from "./machine-lab"
import {add, createSyncLab, doOn, expectDone, expectSame, KICK, SyncLab} from "./sync-lab"

/** Long after the steps of any sync here: a sweep that comes to this does not end by itself. */
export const MOST_STEPS = 2000

const [FIRST, SECOND] = inHashOrder('kick of the studio', 'kick of the laptop')
/** What both show in the end: the work of both, with one sample that both have edited. */
const TOGETHER = {
    [KICK]: FIRST, [copyName(KICK, SECOND)]: SECOND, 'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub',
    'Hats/open.wav': 'open', 'Hats/closed.wav': 'closed, better',
}
const EVERY_VERSION = [...Object.values(TOGETHER), 'closed', 'kick']
const EVERY_HASH: ReadonlySet<string> = new Set(EVERY_VERSION.map(hashOf))

export interface Sweep {
    readonly machines: MachineLab
    /** The laptop, which knows the studio, an archive. Both have work that the other lacks. */
    prepare(): Promise<{laptop: LabMachine; studio: LabMachine}>
    readonly lab: SyncLab
}

export async function createSweep(): Promise<Sweep> {
    const machines = await createMachineLab()
    try {
        const lab = createSyncLab(machines)
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await (await studio.open()).setArchive(true)
        await add(studio, 'Hats/open.wav', 'open')
        await edit(studio, KICK, 'kick of the studio')
        await add(laptop, 'Hats/closed.wav', 'closed')
        await edit(laptop, 'Hats/closed.wav', 'closed, better')
        await edit(laptop, KICK, 'kick of the laptop')
        await doOn(laptop, {kind: 'move', from: 'Bass', to: 'Low'})
        return {
            machines, lab,
            async prepare() {
                const [one, other] = [lab.twin(laptop, 'laptop'), lab.twin(studio, 'studio')]
                await (await other.open()).setArchive(true)
                await lab.connect(one, other)
                return {laptop: one, studio: other}
            },
        }
    } catch (e) {
        await machines.cleanUp()
        throw e
    }
}

/** One more sync here and one there, and everything is as if nothing had happened. */
async function expectFinished({lab}: Sweep, laptop: LabMachine, studio: LabMachine): Promise<void> {
    expectDone(await lab.sync(laptop))
    expect((await (await laptop.open()).status()).sharing).toMatchObject({unsent: 0, notArchived: [], missing: [], unmerged: []})
    expect(EVERY_VERSION.filter(text => !studio.isStored(text))).toEqual([])
    await lab.sync(studio)
    await expectSame(TOGETHER, laptop, studio)
    expect([incomingOf(laptop), incomingOf(studio)]).toEqual([[], []])
}

/** Whatever stopped the sync: the archive has no history from the laptop that names audio which it lacks. */
async function expectAudioFirst(laptop: LabMachine, studio: LabMachine): Promise<void> {
    const journal = await studio.journal()
    const received = (await journal.received()).get(laptop.id)
    if (received !== undefined) {
        const stored = new Set(EVERY_VERSION.filter(text => studio.isStored(text)).map(hashOf))
        const named = [...(await journal.contents(received)).keys()].filter(hash => EVERY_HASH.has(hash))
        expect(named.filter(hash => !stored.has(hash))).toEqual([])
    }
}

/** Names the step in a failure, as one test goes through many. */
export async function atStep(step: number, work: () => Promise<void>): Promise<void> {
    try {
        await work()
    } catch (e) {
        throw new Error(`Step ${step}: ${e instanceof Error ? e.stack : String(e)}`)
    }
}

/** What git is run for only to read. A kill before one of these finds everything as it was after the step before. */
const READING = ['cat-file', 'diff-tree', 'for-each-ref', 'ls-tree', 'merge-base', 'rev-list', 'rev-parse', 'show', 'log', 'fsck']

export const isReading = (command: string, args: readonly string[]): boolean =>
    command === 'git' && args.some(word => READING.includes(word))

/**
 * Kills the sync before one program that it runs to alter something, or file that it renames, links or removes, and does so for each `parts`th of
 * them. How many there are shows when a sync comes to its end. The file with the test has to mock node:fs/promises.
 */
export async function killEach(sweep: Sweep, part: number, parts: number): Promise<number> {
    const killable: CommandRunner = {
        run: (...run) => isReading(run[0], run[1]) ? runner.run(...run) : gate(() => runner.run(...run), 'command'),
    }
    for (let step = part + 1; step < MOST_STEPS; step += parts) {
        let wasKilled = false
        await atStep(step, async () => {
            const {laptop, studio} = await sweep.prepare()
            wasKilled = await runAndKill({left: step, afterwards: false, only: ['command', 'rename', 'link', 'unlink']},
                () => sweep.lab.sync(laptop, {}, {runner: killable}))
            await expectAudioFirst(laptop, studio)
            await expectFinished(sweep, laptop, studio)
        })
        if (!wasKilled) {
            return step
        }
    }
    throw new Error('A sync has no end')
}

/**
 * Stands in for ssh, and cuts the connection with one number. 'before' never reaches the other machine. 'after' does, and
 * what it answers is lost; of rsync and git the first bytes get through.
 */
const CUTTER = `
const {spawn} = require("node:child_process")
const fs = require("node:fs")
const [count, wanted, mode, command, ...words] = process.argv.slice(2)
fs.appendFileSync(count, "x")
const isCut = fs.readFileSync(count).length === Number(wanted)
if (isCut && mode === "before") process.exit(255)
if (!isCut) {
    const child = spawn(command, words, {stdio: "inherit"})
    process.on("SIGTERM", () => child.kill())
    child.on("exit", (code, signal) => process.exit(signal ? 255 : code))
} else {
    const child = spawn(command, words, {stdio: ["inherit", "pipe", "inherit"]})
    const asked = words.join(" ")
    // Swallowing the first byte of these would have both sides wait for each other.
    let left = /peer rsync-/.test(asked) ? 100 : /-pack/.test(asked) ? 1000 : 0
    child.stdout.on("data", chunk => {
        if (left > 0) {
            fs.writeSync(1, chunk.subarray(0, left))
            left -= chunk.length
            if (left <= 0) child.kill()
        }
    })
    child.on("close", () => process.exit(255))
}
`

export type CutMode = 'before' | 'after'

export interface Cutting {
    /** To give as `ssh` in the dependencies of the library that connects. */
    readonly ssh: readonly string[]
    /** How many connections were made. */
    made(): number
}

/** Cuts the connection with this number, counted from 1. Each `name` counts anew. */
export function cutting({sshLab, ssh}: MachineLab, name: string, step: number, mode: CutMode): Cutting {
    const cutter = path.join(sshLab.home, 'cutter.js')
    fs.writeFileSync(cutter, CUTTER)
    const count = path.join(sshLab.home, `cut-${name}`)
    fs.writeFileSync(count, '')
    return {ssh: [process.execPath, cutter, count, `${step}`, mode, ...ssh], made: () => fs.readFileSync(count).length}
}

/** Cuts each connection of a sync in turn, and gives how many there are. */
export async function cutEach(sweep: Sweep, mode: CutMode): Promise<number> {
    const {machines, lab} = sweep
    for (let step = 1; step < MOST_STEPS; step++) {
        const {ssh, made} = cutting(machines, `${mode}-${step}`, step, mode)
        await atStep(step, async () => {
            const {laptop, studio} = await sweep.prepare()
            const report = await lab.sync(laptop, {}, {ssh})
            const [{problem, delivered, audioUnconfirmed}] = report.machines
            // If the machine was not told all, it is told of. After everything had arrived, a cut need not be noticed.
            expect(problem !== null || delivered).toBe(true)
            if (mode === 'before' && made() >= step) {
                expect(problem).not.toBeNull()
            }
            // With rsync 3, a transfer that is cut can look like one that failed. Then history goes on, and it is told what lacks.
            if (audioUnconfirmed === 0) {
                await expectAudioFirst(laptop, studio)
            }
            await expectFinished(sweep, laptop, studio)
        })
        if (made() < step) {
            return step - 1
        }
    }
    throw new Error('A sync has no end')
}
