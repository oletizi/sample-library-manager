/**
 * One short session, as all of this is slow. SYNC_SEEDS=<first>:<count> runs long ones, or others that are short with SYNC_SHORT=1.
 * SYNC_RESULTS=<file> gets a line of JSON for each seed, and SYNC_STEPS=1 prints the steps also if all is well.
 */
import fs from "node:fs"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"
import {session, SessionPlan} from "./session-sync"
import {Tally} from "./session-tools"

const {SYNC_SEEDS, SYNC_SHORT, SYNC_RESULTS, SYNC_STEPS} = process.env
const [first, count] = (SYNC_SEEDS ?? '405:1').split(':').map(Number)
const plans: readonly SessionPlan[] = Array.from({length: count}, (_, index) =>
    ({seed: first + index, isShort: SYNC_SEEDS === undefined || SYNC_SHORT !== undefined}))

/**
 * What the usual seed is chosen for. If a change of the program or of the sessions takes one away, another has to be found. It has to fail
 * without the hash check on arrival, if an unrecorded edit is overwritten, if the history goes before the audio, and if a version gets lost.
 */
const CHOSEN_FOR = ['killed there', 'damaged on the way', 'unrecorded at the end', 'conflicts', 'files of other programs at the end',
    'audio let go of', 'undone or redone without the audio']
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
            fs.appendFileSync(SYNC_RESULTS, `${JSON.stringify({...plan, seconds: Number(seconds()), failure, tally})}\n`)
        }
    }
    try {
        await session(machines, plan, tally, step => told.push(`${told.length}. ${seconds()} s: ${step}`))
    } catch (e) {
        const failure = [
            `Seed ${plan.seed}. To run it alone:`,
            `SYNC_SEEDS=${plan.seed}:1 ${plan.isShort ? 'SYNC_SHORT=1 ' : ''}npx jest test/integration/sync/session-sync-random`,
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
        expect(CHOSEN_FOR.filter(what => !all[what])).toEqual([])
    })
}
