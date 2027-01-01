/** Joins on the command line that are killed at every step, each into a new folder, and then run again with the same words. */
import fs from "node:fs"
import path from "node:path"
import {onlyHeld} from "@/manager/holding/rules"
import {CommandRunner} from "@/manager/process"
import {SyncReport} from "@/manager/sync/types"
import {gate, runAndKill} from "../manager/kill-switch"
import {storeOf} from "../manager/holding-lab"
import {Contents, runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {CLEAN} from "../manager/twin-lab"
import {below, incomingOf} from "./audio-lab"
import {cliWith, idOfUnfinished, joinWords, leftBeside, memberNames, oldCopy, pictureOf} from "./join-lab"
import {LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, expectSame, FILES as ALL, headOf, peersOf} from "./sync-lab"
import {atStep, isReading, MOST_STEPS} from "./sync-sweep"

/** What the old copy on the new machine has of it. */
const OLD = {'Old/b.wav': 'sub', 'mine.wav': 'only here'}
/** Every file alone, so that there are steps between them. */
const LIMITS = {transfer: {files: 1, bytes: 1024, idleS: 120}}

/** The samples in a folder, or all if none is given. */
const filesOf = (folder?: string): Contents =>
    Object.fromEntries(Object.entries(ALL).filter(([name]) => folder === undefined || name.startsWith(`${folder}/`)))

/** Of the audio that is needed, what is on the machine, be it in the store or still where it arrives. */
function arrivedAt(laptop: LabMachine, needed: Contents): number {
    const names = new Set([...below(path.join(laptop.data, 'store')), ...incomingOf(laptop)].map(name => path.basename(name)))
    return new Set(Object.values(needed).map(hashOf).filter(hash => names.has(hash))).size
}

/** It has the history of the other machine, and beyond that only one change, if it is to hold only a folder. */
async function expectOwnChange(laptop: LabMachine, studio: LabMachine, hold?: string): Promise<void> {
    const [{id, kind, machine, parents}] = await (await laptop.open()).log()
    if (hold === undefined) {
        expect(id).toBe(await headOf(studio))
        return
    }
    expect({kind, machine, parents}).toEqual({kind: 'hold', machine: laptop.id, parents: [await headOf(studio)]})
    expect(await (await laptop.open()).holding()).toEqual(onlyHeld([hold]))
}

/** What a kill may leave: nothing under the final name, or a library that is whole but for its audio. */
async function expectWholeOrNothing(laptop: LabMachine, studio: LabMachine, needed: Contents, hold?: string): Promise<void> {
    if (!fs.existsSync(laptop.data)) {
        expect([fs.existsSync(laptop.config), laptop.has('.') ? laptop.snapshot() : {}]).toEqual([false, {}])
        return
    }
    const [all, wanted] = [Object.keys(ALL).length, Object.keys(needed).length]
    expect(await (await laptop.open()).status()).toMatchObject({samples: all, notHeld: {samples: all - wanted}, sharing: {unmerged: []}})
    await expectOwnChange(laptop, studio, hold)
    expect((await peersOf(laptop)).map(({machine}) => machine.id)).toEqual([studio.id])
    expect(needed).toMatchObject(laptop.snapshot())
    if (fs.existsSync(laptop.config)) {
        expect(laptop.snapshot()).toEqual(needed)
    }
}

/** What is left of a join for one folder is not gone on with for another, and stays as it is. */
async function expectOthersRefused(laptop: LabMachine, run: () => ReturnType<typeof cliWith>): Promise<void> {
    const left = () => [laptop.data, `${laptop.data}.partial`].filter(name => fs.existsSync(name)).map(pictureOf)
    const before = left()
    const {code, out} = await run()
    expect([code, JSON.parse(out).error]).toEqual([1, expect.objectContaining({
        code: 'ALREADY_EXISTS', message: expect.stringContaining('It was begun with --hold for'),
    })])
    expect(left()).toEqual(before)
}

/**
 * Kills the join before one program that it runs to alter something, folder that it makes, or file that it renames, links or removes,
 * and does so for each `parts`th of them. With `hold` the join is for that folder alone, and is refused for another before it goes on.
 * What is only passing is left out. How many there are shows when a join comes to its end. The file with the test has to mock
 * node:fs/promises.
 */
export async function killEachJoin(machines: MachineLab, part: number, parts: number, hold?: string): Promise<number> {
    const needed = filesOf(hold)
    const lab = createSyncLab(machines)
    // One for all: a join changes nothing in it.
    const studio = await lab.machine('studio', ALL)
    const killable: CommandRunner = {
        run: (...run) => isReading(run[0], run[1]) ? runner.run(...run) : gate(() => runner.run(...run), 'command'),
    }
    for (let step = part + 1; step < MOST_STEPS; step += parts) {
        let wasKilled = false
        await atStep(step, async () => {
            const laptop = lab.newcomer('laptop')
            const old = oldCopy(laptop, OLD)
            const before = pictureOf(old)
            const wordsFor = (folder?: string) =>
                [...joinWords(laptop, studio, '--audio-from', old), ...folder === undefined ? [] : ['--hold', folder], '--json']
            const words = wordsFor(hold)
            wasKilled = await runAndKill({left: step, afterwards: false, only: ['command', 'mkdir', 'rm', 'rename', 'link']},
                () => cliWith(machines, laptop, {runner: killable, limits: LIMITS}, ...words))
            await expectWholeOrNothing(laptop, studio, needed, hold)
            const id = idOfUnfinished(laptop)
            if (id !== null && hold !== undefined) {
                await expectOthersRefused(laptop, () => cliWith(machines, laptop, {limits: LIMITS}, ...wordsFor('Bass')))
            }
            if (id === null && fs.existsSync(laptop.config)) {
                // Only tidying up was left.
                expect((await lab.cli(laptop, 'sync')).code).toBe(0)
            } else {
                const arrived = arrivedAt(laptop, needed)
                const {code, out} = await cliWith(machines, laptop, {limits: LIMITS}, ...words)
                expect([code, out]).toEqual([0, expect.any(String)])
                const {report, taken}: {report: SyncReport; taken: {files: number}} = JSON.parse(out)
                expect(taken.files + report.machines[0].audioFetched).toBe(Object.keys(needed).length - arrived)
                expect(laptop.id).toBe(id ?? laptop.id)
            }
            expect(await (await laptop.open()).status()).toMatchObject({pending: false, waiting: [], lastCopies: [], scan: CLEAN})
            expect([laptop.snapshot(), storeOf(laptop)]).toEqual([needed, Object.values(needed).map(hashOf).sort()])
            await expectOwnChange(laptop, studio, hold)
            await expectSame(ALL, studio)
            expect([pictureOf(old), incomingOf(laptop), idOfUnfinished(laptop)]).toEqual([before, [], null])
            // What was to replace a file and never did has a name of its own.
            expect(leftBeside(laptop).filter(name => !name.includes('.new-'))).toEqual(memberNames(laptop))
        })
        if (!wasKilled) {
            return step
        }
    }
    throw new Error('A join has no end')
}
