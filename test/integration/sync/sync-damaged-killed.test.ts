/** A sync that puts sound audio in the place of a damaged stored copy, killed before each file that it renames or links. */
import fs from "node:fs"
import path from "node:path"
import {runAndKill} from "../manager/kill-switch"
import {incomingOf, overwrite, storedAt} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {add, createSyncLab, expectDone, expectSame, FILES} from "./sync-lab"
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

const AGAIN = 'Hats/again.wav'
const DAMAGED = '#ick'

/** What is in the store under the name of the audio, and beside it. */
function storedOf(machine: LabMachine): {readonly here: string; readonly beside: readonly string[]} {
    const file = storedAt(machine, 'kick')
    const beside = fs.readdirSync(path.dirname(file)).filter(name => name.includes('.damaged-'))
    return {here: fs.readFileSync(file, 'utf8'), beside: beside.map(name => fs.readFileSync(path.join(path.dirname(file), name), 'utf8'))}
}

it('always has the damaged copy or a sound one, and the next sync finishes it', async () => {
    const lab = createSyncLab(machines)
    const studio = await lab.machine('studio')
    const source = lab.twin(studio, 'laptop')
    await add(studio, AGAIN, 'kick')
    const seen = new Set<string>()
    let step = 1
    for (let wasKilled = true; wasKilled; step++) {
        expect(step).toBeLessThan(MOST_STEPS)
        await atStep(step, async () => {
            const laptop = lab.twin(source, 'laptop')
            await lab.connect(laptop, studio)
            overwrite(storedAt(laptop, 'kick'), DAMAGED)
            wasKilled = await runAndKill({left: step, afterwards: false, only: ['rename', 'link']}, () => lab.sync(laptop))
            const {here, beside} = storedOf(laptop)
            // The damaged one is only gone from its name when it has another and a sound one is there.
            expect([[DAMAGED, 0], [DAMAGED, 1], ['kick', 1]]).toContainEqual([here, beside.length])
            seen.add(`${here} ${beside.length} ${fs.existsSync(path.join(laptop.folder, AGAIN))}`)
            expectDone(await lab.sync(laptop))
            await expectSame({...FILES, [AGAIN]: 'kick'}, laptop, studio)
            const after = storedOf(laptop)
            expect([after.here, new Set(after.beside)]).toEqual(['kick', new Set([DAMAGED])])
            expect(incomingOf(laptop)).toEqual([])
        })
    }
    // Before the replacement, in the middle of it, after it, and after the sample was in its place.
    expect([...seen].sort()).toEqual([`${DAMAGED} 0 false`, `${DAMAGED} 1 false`, 'kick 1 false', 'kick 1 true'])
}, 900_000)
