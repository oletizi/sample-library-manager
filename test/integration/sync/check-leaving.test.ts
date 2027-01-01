/** A check reads for hours, and a sync can let go of audio meanwhile. That is not missing. What is held and gone still is. */
import {CheckReport, checkLibrary} from "@/manager/check"
import {loadState} from "@/manager/folder-state"
import {openParts} from "@/manager/library-parts"
import {hold, release} from "../manager/holding-lab"
import {runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {edit} from "../manager/twin-lab"
import {storedOf, syncAgreed, withoutDrums} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, FILES, KICK, lose, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const SUB = 'Bass/sub.wav'
const IN_ORDER = {ok: true, missing: [], oldVersions: [], damaged: [], affected: [], absent: [], waiting: [], lastCopies: [], edited: []}

/** A check of this machine, in which this is done once it knows what belongs here and begins to read. */
async function checkWhile(machine: LabMachine, work: () => Promise<unknown>): Promise<CheckReport> {
    const {layout, machine: {id, sharesBlocks}, journal, store} = await openParts(machine.folder, runner, () => new Date())
    let begun: Promise<unknown> | undefined
    return checkLibrary({
        layout, machine: id, journal, runner, sharesBlocks,
        store: {
            ...store,
            async condition(hash) {
                await (begun ??= work())
                return store.condition(hash)
            },
        },
        async readState() {
            const state = await loadState(layout.state)
            if (!state) {
                throw new Error('There is no state file')
            }
            return state
        },
    })
}

it('a sample that another machine moved out of what is held here is not told as missing', async () => {
    const {studio, laptop} = await withoutDrums(lab)
    await edit(laptop, SUB, 'sub, lower')
    await syncAgreed(lab, laptop)
    const report = await checkWhile(laptop, async () => {
        await lab.sync(studio)
        await doOn(studio, {kind: 'move', from: SUB, to: 'Drums/sub.wav'})
        await syncAgreed(lab, laptop)
        expect(storedOf(laptop, 'sub', 'sub, lower')).toEqual([])
    })
    expect(report).toMatchObject(IN_ORDER)
})

it('nor is a folder that is released, and what is held and gone is told all the same', async () => {
    const {laptop} = await withoutDrums(lab, {...FILES, 'Keys/organ.wav': 'organ'})
    await syncAgreed(lab, laptop)
    const report = await checkWhile(laptop, async () => {
        await doOn(laptop, release('Bass'))
        await syncAgreed(lab, laptop)
        expect(storedOf(laptop, 'sub', 'organ')).toEqual(['organ'])
        lose(laptop, 'organ')
    })
    expect(report).toMatchObject({...IN_ORDER, ok: false, missing: [hashOf('organ')], affected: ['Keys/organ.wav']})
})

it('what was not held when the check began, and is by its end, is told if it is gone', async () => {
    const {laptop} = await withoutDrums(lab)
    const report = await checkWhile(laptop, async () => {
        lose(laptop, 'kick')
        await doOn(laptop, hold('Drums'))
    })
    expect(report).toMatchObject({ok: false, missing: [hashOf('kick')], affected: [KICK]})
})
