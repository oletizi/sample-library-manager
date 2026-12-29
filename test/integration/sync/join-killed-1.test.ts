import {killEachJoin} from "./join-sweep"
import {createMachineLab, LAB_TIMEOUT, MachineLab} from "./machine-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('../manager/kill-switch')>('../manager/kill-switch').killableFilePromises())

let machines: MachineLab
beforeAll(async () => {
    machines = await createMachineLab()
}, LAB_TIMEOUT)
afterAll(() => machines?.cleanUp())

describe('join, part 1 of 3', () => {
    it('killed at every step: run again with the same words, it goes on, and audio that had arrived is not fetched again', async () => {
        expect(await killEachJoin(machines, 0, 3)).toBeGreaterThan(20)
    }, 900_000)
})
