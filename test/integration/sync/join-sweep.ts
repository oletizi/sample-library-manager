/** Joins on the command line that are killed at every step, each into a new folder, and then run again with the same words. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SyncReport} from "@/manager/sync/types"
import {gate, runAndKill} from "../manager/kill-switch"
import {Contents, runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {below, incomingOf} from "./audio-lab"
import {cliWith, idOfUnfinished, joinWords, leftBeside, memberNames, oldCopy, pictureOf} from "./join-lab"
import {LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, expectSame, FILES, headOf, peersOf} from "./sync-lab"
import {atStep, isReading, MOST_STEPS} from "./sync-sweep"

const ALL: Contents = {...FILES, 'Hats/open.wav': 'open'}
/** What the old copy on the new machine has of it. */
const OLD = {'a.wav': 'open', 'Old/b.wav': 'sub', 'mine.wav': 'only here'}
/** Every file alone, so that there are steps between them. */
const LIMITS = {transfer: {files: 1, bytes: 1024, idleS: 120}}

/** Of the audio that is needed, what is on the machine, be it in the store or still where it arrives. */
function arrivedAt(laptop: LabMachine): number {
    const names = new Set([...below(path.join(laptop.data, 'store')), ...incomingOf(laptop)].map(name => path.basename(name)))
    return new Set(Object.values(ALL).map(hashOf).filter(hash => names.has(hash))).size
}

/** What a kill may leave: nothing under the final name, or a library that is whole but for its audio. */
async function expectWholeOrNothing(laptop: LabMachine, studio: LabMachine): Promise<void> {
    if (!fs.existsSync(laptop.data)) {
        expect([fs.existsSync(laptop.config), laptop.has('.') ? laptop.snapshot() : {}]).toEqual([false, {}])
        return
    }
    const status = await (await laptop.open()).status()
    expect(status).toMatchObject({head: await headOf(studio), samples: Object.keys(ALL).length})
    expect((await peersOf(laptop)).map(({machine}) => machine.id)).toEqual([studio.id])
    expect(ALL).toMatchObject(laptop.snapshot())
    if (fs.existsSync(laptop.config)) {
        expect(laptop.snapshot()).toEqual(ALL)
    }
}

/**
 * Kills the join before one program that it runs to alter something, or folder or file that it makes, renames, links or removes, and does so for
 * each `parts`th of them. How many there are shows when a join comes to its end. The file with the test has to mock node:fs/promises.
 */
export async function killEachJoin(machines: MachineLab, part: number, parts: number): Promise<number> {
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
            const words = [...joinWords(laptop, studio, '--audio-from', old), '--json']
            wasKilled = await runAndKill({left: step, afterwards: false, only: ['command', 'mkdir', 'rm', 'rename', 'link', 'unlink']},
                () => cliWith(machines, laptop, {runner: killable, limits: LIMITS}, ...words))
            await expectWholeOrNothing(laptop, studio)
            const id = idOfUnfinished(laptop)
            if (id === null && fs.existsSync(laptop.config)) {
                // Only tidying up was left.
                expect((await lab.cli(laptop, 'sync')).code).toBe(0)
            } else {
                const arrived = arrivedAt(laptop)
                const {code, out} = await cliWith(machines, laptop, {limits: LIMITS}, ...words)
                expect([code, out]).toEqual([0, expect.any(String)])
                const {report, taken}: {report: SyncReport; taken: {files: number}} = JSON.parse(out)
                expect(taken.files + report.machines[0].audioFetched).toBe(Object.keys(ALL).length - arrived)
                expect(laptop.id).toBe(id ?? laptop.id)
            }
            await expectSame(ALL, laptop, studio)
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
