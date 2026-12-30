import {killEachJoin} from "./join-sweep"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

let machines: MachineLab
beforeAll(async () => {
    machines = await createMachineLab()
}, LAB_TIMEOUT)
afterAll(() => machines?.cleanUp())

describe('join --hold, part 2 of 3', () => {
    it('that join killed at every step and run again brings just that folder, and records once that this machine holds it', async () => {
        expect(await killEachJoin(machines, 1, 3, 'Drums')).toBeGreaterThan(20)
    }, 900_000)
})
