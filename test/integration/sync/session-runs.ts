/**
 * Runs random sessions as tests: one short one, as all of this is slow. SYNC_SEEDS=<first>:<count> runs others, which are long, or as
 * short as the usual one with SYNC_SHORT=1. SYNC_RESULTS=<file> gets a line of JSON for each seed, and SYNC_STEPS=1 prints the steps also if
 * all is well.
 */
import fs from "node:fs"
import path from "node:path"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"
import {session, SessionPlan} from "./session-sync"
import {Tally} from "./session-tools"

export interface UsualSession extends SessionPlan {
    /** What the seed is chosen for. If a change of the program or of the sessions takes one away, another has to be found. */
    readonly chosenFor: readonly string[]
}

/** Makes the tests of the file that is given. */
export function testSessions(file: string, {seed: usualSeed, only, chosenFor}: UsualSession): void {
    const {SYNC_SEEDS, SYNC_SHORT, SYNC_RESULTS, SYNC_STEPS} = process.env
    const [first, count] = (SYNC_SEEDS ?? `${usualSeed}:1`).split(':').map(Number)
    const isShort = SYNC_SEEDS === undefined || SYNC_SHORT !== undefined
    const plans: readonly SessionPlan[] = Array.from({length: count}, (_, index) => ({seed: first + index, only: isShort ? only : null}))
    const all: Tally = {}

    let machines: MachineLab
    beforeAll(async () => {
        machines = await createMachineLab()
    }, LAB_TIMEOUT)
    afterAll(() => machines?.cleanUp())

    test.each(plans)('seed $seed', async plan => {
        const [tally, told, begun]: [Tally, string[], number] = [{}, [], Date.now()]
        const seconds = (): string => ((Date.now() - begun) / 1000).toFixed(1)
        const save = (failure: string | null): void => {
            if (SYNC_RESULTS) {
                fs.appendFileSync(SYNC_RESULTS, `${JSON.stringify({seed: plan.seed, isShort, seconds: Number(seconds()), failure, tally})}\n`)
            }
        }
        try {
            await session(machines, plan, tally, step => told.push(`${told.length}. ${seconds()} s: ${step}`))
        } catch (e) {
            const failure = [
                `Seed ${plan.seed}. To run it alone:`,
                `SYNC_SEEDS=${plan.seed}:1 ${isShort ? 'SYNC_SHORT=1 ' : ''}npx jest test/integration/sync/${path.basename(file, '.test.ts')}`,
                ...told, e instanceof Error ? e.stack : String(e),
            ].join('\n')
            save(failure)
            throw new Error(failure)
        }
        if (SYNC_STEPS) {
            console.log(told.join('\n'))
        }
        save(null)
        Object.entries(tally).forEach(([what, times]) => all[what] = (all[what] ?? 0) + times)
    }, 600_000)

    if (SYNC_SEEDS === undefined) {
        test('what the seed was chosen for has happened', () => {
            expect(chosenFor.filter(what => !all[what])).toEqual([])
        })
    }
}
