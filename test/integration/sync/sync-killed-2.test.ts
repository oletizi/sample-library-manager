import {LAB_TIMEOUT} from "./machine-lab"
import {createSweep, killEach, Sweep} from "./sync-sweep"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

let sweep: Sweep
beforeAll(async () => {
    sweep = await createSweep()
}, LAB_TIMEOUT)
afterAll(() => sweep?.machines.cleanUp())

it('killed at every step, and then run again, ends as if it had not been: part 2 of 4', async () => {
    expect(await killEach(sweep, 1, 4)).toBeGreaterThan(20)
}, 900_000)
