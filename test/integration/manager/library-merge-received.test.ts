/** Merging what other machines have delivered, when they cannot be reached. */
import {ManagerError} from "@/manager/errors"
import {openJournal} from "@/manager/journal/git-journal"
import {inboxRef} from "@/manager/journal/passing-refs"
import {carryOut, createLibraryLab, LibraryLab, runner, stoppingAt} from "./library-lab"
import {CommandRunner} from "@/manager/process"
import {createFakeSsh} from "./fake-ssh"
import {createTwin, deliver, expectBoth, journalOf, machineOf, pull} from "./twin-lab"

let ours: LibraryLab
let others: LibraryLab[]

beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init({'kick.wav': 'kick'})
    others = ['laptop', 'desk'].map(name => createTwin(ours, name))
        .sort((one, two) => machineOf(one) < machineOf(two) ? -1 : 1)
})
afterEach(() => [ours, ...others].forEach(lab => lab.cleanUp()))

const journalIn = (lab: LibraryLab) =>
    openJournal(runner, journalOf(lab), {id: machineOf(lab), name: 'x'}, () => new Date())

/** Brings the audio and the history of one machine, which are not merged by that. */
async function deliverAll(from: LibraryLab): Promise<string> {
    deliver(from, ours)
    const [journal, ref] = [await journalIn(from), inboxRef(machineOf(from), new Date())]
    const head = await journal.head()
    await journal.deliver(head, {address: 'ours', journal: journalOf(ours), ssh: createFakeSsh(from.root).words}, ref)
    return (await journalIn(ours)).accept(ref, machineOf(from))
}

async function addTo(lab: LibraryLab, name: string): Promise<void> {
    await carryOut(await lab.open(), {kind: 'add', sources: [lab.writeOutside(name, name)], into: ''})
}

it('mergeReceived merges what several machines delivered, and does nothing the second time', async () => {
    const library = await ours.open()
    expect(await library.mergeReceived()).toEqual([])
    await addTo(others[0], 'one.wav')
    await addTo(others[1], 'two.wav')
    const heads = [await deliverAll(others[0]), await deliverAll(others[1])]
    const before = await library.status()

    const results = await library.mergeReceived()
    expect(results).toMatchObject([
        {change: heads[0], affected: 1, merged: 'forwarded', missing: []}, {affected: 1, merged: 'merged', missing: []}])
    const {head} = await library.status()
    expect(head).toBe(results[1].change)
    expect(head).not.toBe(before.head)
    expect((await library.show(head)).change).toMatchObject({kind: 'merge', from: machineOf(others[1])})
    const files = {'kick.wav': 'kick', 'one.wav': 'one.wav', 'two.wav': 'two.wav'}
    await expectBoth([ours], files)

    expect(await library.mergeReceived()).toEqual([])
    expect((await library.status()).head).toBe(head)
    await pull(others[0], ours)
    await expectBoth([ours, others[0]], files)
})

it('passes over a machine whose changes came with those of another', async () => {
    await addTo(others[1], 'one.wav')
    await pull(others[0], others[1])
    await addTo(others[0], 'two.wav')
    // Neither is contained in ours until the first one is merged, which has the second in it.
    await deliverAll(others[1])
    const head = await deliverAll(others[0])
    expect(await (await ours.open()).mergeReceived()).toMatchObject([{change: head, affected: 2, merged: 'forwarded'}])
})

it('names the change that the folder has not followed, not one before it', async () => {
    await addTo(others[0], 'one.wav')
    await addTo(others[1], 'two.wav')
    const first = await deliverAll(others[0])
    await deliverAll(others[1])
    let times = 0
    const stopping = stoppingAt('committed').onStep
    const library = await ours.open({onStep: step => step === 'committed' && ++times === 2 ? stopping?.(step) : undefined})
    const error: unknown = await library.mergeReceived().then(() => null, e => e)
    const {head, pending} = await library.status()
    expect(head).not.toBe(first)
    expect(pending).toBe(true)
    expect(error).toMatchObject({code: 'RECORDED_NOT_APPLIED', change: head})
    expect(await library.mergeReceived()).toEqual([])
    await library.finishPending()
    await expectBoth([ours], {'kick.wav': 'kick', 'one.wav': 'one.wav', 'two.wav': 'two.wav'})
})

it.each([
    ['of ours', new ManagerError('COMMAND_FAILED', 'the disk is full', ['full'])],
    ['of the system', new Error('the disk is full')],
])('says that the first of two is merged if the second fails before it is recorded, with an error %s', async (_, failure) => {
    await addTo(others[0], 'one.wav')
    await addTo(others[1], 'two.wav')
    const first = await deliverAll(others[0])
    await deliverAll(others[1])
    const breaking: CommandRunner = {
        run: (command, args, options) => args.includes('fast-import')
            ? Promise.reject(failure) : runner.run(command, args, options),
    }
    const work = (await ours.open({runner: breaking})).mergeReceived()
    await expect(work).rejects.toMatchObject(failure instanceof ManagerError ? {code: 'COMMAND_FAILED', details: ['full']} : {cause: failure})
    await expect(work).rejects.toThrow(/^the disk is full\. The changes of one other machine were merged before that/)
    const library = await ours.open()
    expect(await library.status()).toMatchObject({head: first, pending: false})
    await expectBoth([ours], {'kick.wav': 'kick', 'one.wav': 'one.wav'})
    expect(await library.mergeReceived()).toMatchObject([{merged: 'merged'}])
})
