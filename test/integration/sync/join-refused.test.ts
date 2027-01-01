/** A join that is refused because of the folders that it was to hold, when taking it back does not come to its end. */
import fs from "node:fs"
import {onlyHeld} from "@/manager/holding/rules"
import {refusal} from "../manager/library-lab"
import {join, joinCli, leftBeside, memberNames} from "./join-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, SyncLab} from "./sync-lab"

/** The folder whose removal is cut off once the note about the machine is gone, or null. */
let mockCutAt: string | null = null
jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const real = jest.requireActual<typeof import('node:fs')>('node:fs')
    return {
        ...actual,
        rm: async (...[file, options]: Parameters<typeof actual.rm>) => {
            const note = `${String(file)}/machine.json`
            if (file === mockCutAt && real.existsSync(note)) {
                await actual.rm(note)
                throw new Error('cut off')
            }
            return actual.rm(file, options)
        },
    }
})

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
let studio: LabMachine
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
    studio = await lab.machine('studio')
}, LAB_TIMEOUT)
afterEach(() => {
    mockCutAt = null
})
afterAll(() => machines?.cleanUp())

describe('a refused join whose removal is cut off', () => {
    it.each([['the same folder', 'Drumz', 1], ['another folder', 'Bass', 0]])('is cleared by the next one, for %s', async (_, folder, expected) => {
        const laptop = lab.newcomer('laptop')
        mockCutAt = `${laptop.data}.partial`
        await joinCli(lab, laptop, studio, '--hold', 'Drumz')
        // It was cut off indeed.
        expect([fs.existsSync(mockCutAt), fs.existsSync(`${mockCutAt}/machine.json`)]).toEqual([true, false])
        mockCutAt = null
        const {code, out} = await joinCli(lab, laptop, studio, '--hold', folder, '--json')
        expect([code, JSON.parse(out).error?.code]).toEqual([expected, expected === 0 ? undefined : 'NOT_FOUND'])
        expect(leftBeside(laptop)).toEqual(expected === 0 ? memberNames(laptop) : [])
        if (expected === 0) {
            expect(await (await laptop.open()).holding()).toEqual(onlyHeld(['Bass']))
        }
    })

    it('tells why it was refused, and not what went wrong with the removal', async () => {
        const laptop = lab.newcomer('laptop')
        mockCutAt = `${laptop.data}.partial`
        expect(await refusal(join(machines, laptop, studio, {hold: ['Drumz']}))).toMatchObject({code: 'NOT_FOUND', details: ['Drumz']})
    })

    it('tells why it was refused, and not what went wrong with taking back what the caller has noted', async () => {
        const laptop = lab.newcomer('laptop')
        const onWithdrawn = jest.fn(() => Promise.reject(new Error('no access')))
        expect(await refusal(join(machines, laptop, studio, {hold: ['Drumz'], onWithdrawn}))).toMatchObject({code: 'NOT_FOUND', details: ['Drumz']})
        expect(onWithdrawn).toHaveBeenCalledTimes(1)
    })
})
