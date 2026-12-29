import {LAB_TIMEOUT} from "./machine-lab"
import {createSweep, cutEach, Sweep} from "./sync-sweep"

let sweep: Sweep
beforeAll(async () => {
    sweep = await createSweep()
}, LAB_TIMEOUT)
afterAll(() => sweep?.machines.cleanUp())

it('the connection cut at every step: nothing is lost, and the next sync ends right: cut when that has done its part', async () => {
    expect(await cutEach(sweep, 'after')).toBeGreaterThan(8)
}, 900_000)
