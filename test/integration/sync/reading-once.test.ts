/** How often a large library is read. It takes seconds each time, so a machine that holds only a part is not to read it more often than another. */
import {CommandRunner} from "@/manager/process"
import {release} from "../manager/holding-lab"
import {runner} from "../manager/library-lab"
import {withArchive} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, expectDone, SyncLab} from "./sync-lab"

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

interface Reads {
    /** All records of the library at one change. */
    records: number
    /** Every file that any change ever altered. */
    history: number
}

/** Counts what of the journal is read here while a machine does something. */
async function readsOf(machine: LabMachine, work: (library: Awaited<ReturnType<LabMachine['open']>>) => Promise<unknown>): Promise<Reads> {
    const reads: Reads = {records: 0, history: 0}
    const counting: CommandRunner = {
        run(command, args, options) {
            reads.records += args.includes('ls-tree') && args.includes('records') ? 1 : 0
            reads.history += args.includes('log') && args.includes('--raw') ? 1 : 0
            return runner.run(command, args, options)
        },
    }
    await work(await machine.open({runner: counting, ssh: machines.ssh}))
    return reads
}

it('status and a sync with nothing to do read the library no more often on a machine that holds only a part of it', async () => {
    const {studio, laptop} = await withArchive(lab)
    expectDone(await lab.sync(laptop))
    const status = () => readsOf(laptop, library => library.status())
    const sync = () => readsOf(laptop, async library => expectDone(await library.sync()))
    const whole = {status: await status(), sync: await sync()}
    expect(whole.status).toEqual({records: 1, history: 1})

    await doOn(laptop, release('Drums'))
    // While audio waits to go too.
    expect(await status()).toEqual(whole.status)
    expectDone(await lab.sync(laptop))
    await doOn(studio, {kind: 'move', from: 'Drums', to: 'Percussion'})
    expectDone(await lab.sync(laptop))
    expect({status: await status(), sync: await sync()}).toEqual(whole)
})

it('to tell that a machine holds everything reads no sample', async () => {
    const {laptop} = await withArchive(lab)
    expect(await readsOf(laptop, async library => expect(await library.holding()).toEqual([]))).toEqual({records: 0, history: 0})
})
