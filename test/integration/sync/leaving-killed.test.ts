/** A sync that lets go of stored audio, killed before and after each file that it removes. */
import fs from "node:fs"
import {release} from "../manager/holding-lab"
import {runAndKill} from "../manager/kill-switch"
import {hashOf} from "../manager/sample-folder"
import {overwrite, storedAt, withProgram} from "./audio-lab"
import {damagedListOf, marksIn, setArchive, storedOf} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, expectDone, FILES} from "./sync-lab"
import {atStep, MOST_STEPS} from "./sync-sweep"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

let machines: MachineLab
beforeAll(async () => {
    machines = await createMachineLab()
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const [AWAY, HERE] = [['kick', 'snare', 'ride'], ['sub']]

it.each([false, true])('killed between two files and run again: the rest goes, and check is ok (after the file: %s)', async afterwards => {
    const lab = createSyncLab(machines)
    const studio = await lab.machine('studio', {...FILES, 'Drums/ride.wav': 'ride'})
    const source = lab.twin(studio, 'laptop')
    await setArchive(studio, true)
    const left = new Set<number>()
    let [wasNoted, wasMarked] = [false, false]
    const mute = withProgram(machines, studio, `mute-${studio.name}`, '[ "$2" = rsync-out ] && exit 1', 'exec $real "$@"')
    let step = 1
    for (let wasKilled = true; wasKilled; step++) {
        expect(step).toBeLessThan(MOST_STEPS)
        await atStep(step, async () => {
            const laptop = lab.twin(source, 'laptop')
            await lab.connect(laptop, mute)
            await doOn(laptop, release('Drums'))
            // One of them is known to be damaged, and cannot be replaced.
            overwrite(storedAt(laptop, 'kick'), '#ick')
            fs.writeFileSync(damagedListOf(laptop), `${hashOf('kick')}\n`)
            wasKilled = await runAndKill({left: step, afterwards, only: ['unlink']}, () => lab.sync(laptop))
            const waiting = storedOf(laptop, ...AWAY).length
            left.add(waiting)
            expect([storedOf(laptop, ...HERE), storedOf(studio, ...AWAY, ...HERE)]).toEqual([HERE, [...AWAY, ...HERE]])
            // Killed after the removal, and before that was noted.
            wasNoted ||= storedOf(laptop, 'kick').length === 0 && fs.readFileSync(damagedListOf(laptop), 'utf8') !== ''
            wasMarked ||= marksIn(laptop).length > 0
            // This works meanwhile. A check would, too, but puts the list in order itself.
            expect((await (await laptop.open()).status()).sharing.missing).toEqual([])
            await lab.connect(laptop, studio)
            const report = await lab.sync(laptop)
            expectDone(report)
            expect([report.released.files, report.stillLeaving.files, storedOf(laptop, ...AWAY)]).toEqual([waiting, 0, []])
            expect((await (await laptop.open()).check()).ok).toBe(true)
            expect([fs.readFileSync(damagedListOf(laptop), 'utf8'), marksIn(laptop)]).toEqual(['', []])
            expect(laptop.snapshot()).toEqual({'Bass/sub.wav': 'sub'})
        })
    }
    // Which of them went first is by chance, but not that the last one had gone.
    expect([wasNoted || !afterwards, wasMarked]).toEqual([true, !afterwards])
    // Among them a kill when some of it had gone and some had not.
    expect([...left].some(count => count > 0 && count < AWAY.length)).toBe(true)
}, 600_000)
