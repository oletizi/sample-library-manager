import {killEachImport} from "./import-sweep"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

it('killed at every step, the change is recorded whole or not at all, and the next import ends as if nothing had happened: part 2 of 2', async () => {
    const {steps, before, after} = await killEachImport(1, 2)
    expect(steps).toBeGreaterThan(40)
    expect(Math.min(before, after)).toBeGreaterThan(5)
}, 900_000)
