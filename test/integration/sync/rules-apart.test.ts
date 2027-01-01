/**
 * A machine that chose its folders, was put back from a backup made before that, and chose again. Both choices stand side by side then, and
 * what either of them holds is held, on every machine that works it out, until the machine chooses once more.
 */
import fs from "node:fs"
import path from "node:path"
import {partOf} from "@/manager/holding/part"
import {onlyHeld, Rules} from "@/manager/holding/rules"
import {ChangeId, Operation} from "@/manager/types"
import {hold, holdOnly, release} from "../manager/holding-lab"
import {carryOut, Contents} from "../manager/library-lab"
import {setArchive, storedOf, withArchive} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, expectDone, FILES, SyncLab} from "./sync-lab"

jest.setTimeout(240_000)

const KEYS: Contents = {...FILES, 'Keys/organ.wav': 'organ'}
const TOLD = 'stand side by side'

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

/** The journal has the rules of the change with the higher ID in the file of the machine. What is held must not go by that. */
const ORDERS = [['the older choice has the higher ID', true], ['the newer choice has the higher ID', false]] as const

function putBack({root}: LabMachine, backup: string): void {
    fs.rmSync(root, {recursive: true, force: true})
    fs.cpSync(backup, root, {recursive: true, preserveTimestamps: true})
}

function backedUp({root}: LabMachine): string {
    const backup = fs.mkdtempSync(path.join(machines.sshLab.home, 'backup-'))
    fs.cpSync(root, backup, {recursive: true, preserveTimestamps: true})
    return backup
}

/** Types it until the change has an ID as wanted, each time as if the last one had not been typed. */
async function typeUntil(machine: LabMachine, operation: Operation, isWanted: (id: ChangeId) => boolean): Promise<void> {
    const before = backedUp(machine)
    for (let second = 0; second < 100; second++) {
        const library = await machine.open({now: () => new Date(Date.now() + second * 1000)})
        if (isWanted((await carryOut(library, operation)).change)) {
            return
        }
        putBack(machine, before)
    }
    throw new Error('No change got an ID as wanted')
}

/**
 * The laptop types `older` and syncs, is put back to what it was before that, types what is in `newer`, and learns of its older choice. The
 * last of `newer` gets an ID above or below that of the older one. `meanwhile` is done on the other machine after the older choice came there.
 */
async function apart(older: Operation, newer: readonly Operation[], isOlderHigher: boolean, files = FILES,
                     meanwhile: (studio: LabMachine) => Promise<unknown> = async () => undefined): Promise<{studio: LabMachine; laptop: LabMachine}> {
    const {studio, laptop} = await withArchive(lab, files)
    const backup = backedUp(laptop)
    // Not among the lowest or highest, so that the other one soon has an ID on the side that is wanted.
    let first: ChangeId = ''
    await typeUntil(laptop, older, id => {
        first = id
        return id > '3' && id < 'd'
    })
    await lab.sync(laptop)
    await lab.sync(studio)
    await meanwhile(studio)
    putBack(laptop, backup)
    for (const operation of newer.slice(0, -1)) {
        await doOn(laptop, operation)
    }
    await typeUntil(laptop, newer[newer.length - 1], id => isOlderHigher === (first > id))
    await lab.sync(laptop)
    await lab.sync(studio)
    return {studio, laptop}
}

/** What the laptop holds, as each of these machines works it out. */
async function heldBy(laptop: LabMachine, ...on: readonly LabMachine[]): Promise<readonly Rules[]> {
    return Promise.all(on.map(async machine => {
        const journal = await machine.journal()
        const head = await journal.head()
        return (await partOf(journal, laptop.id, head, await journal.records(head))).rules
    }))
}

const statusOf = async (machine: LabMachine) => (await machine.open()).status()

describe.each(ORDERS)('%s', (_, isOlderHigher) => {
    it('a folder that only one of the choices releases stays, sync and status tell it, and one command settles it', async () => {
        const {studio, laptop} = await apart(release('Drums'), [release('Bass')], isOlderHigher)
        const {code, out} = await lab.cli(laptop, 'sync')
        expect([code, out]).toEqual([0, expect.stringContaining(TOLD)])
        expect(out).toContain('This machine holds the whole library.')
        expect(out).toMatch(/sample-library hold.*sample-library release/)
        // The audio that the older choice had let go of has come back.
        expect([laptop.snapshot(), storedOf(laptop, 'kick', 'snare', 'sub')]).toEqual([FILES, ['kick', 'snare', 'sub']])
        expect(await heldBy(laptop, laptop, studio)).toEqual([[], []])
        expect(await statusOf(laptop)).toMatchObject({unsettledRules: [], notHeld: {samples: 0}, waiting: []})
        expect((await lab.cli(laptop, 'status')).out).toContain(TOLD)
        expect((await lab.sync(laptop)).unsettledRules).toEqual([])
        // It is no matter of the other machine.
        expect(await lab.sync(studio)).toMatchObject({unsettledRules: null})
        expect((await lab.cli(studio, 'status')).out).not.toContain(TOLD)

        const typed = await lab.cli(laptop, 'release', path.join(laptop.folder, 'Bass'))
        expect(typed).toMatchObject({code: 0, out: expect.stringMatching(/Done: change \w+, 1 sample\./)})
        expect((await lab.sync(laptop)).unsettledRules).toBeNull()
        expectDone(await lab.sync(studio))
        expect(await heldBy(laptop, laptop, studio)).toEqual([[{folder: 'Bass', held: false}], [{folder: 'Bass', held: false}]])
        expect([laptop.snapshot(), storedOf(laptop, 'kick', 'snare', 'sub')])
            .toEqual([{'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare'}, ['kick', 'snare']])
        expect((await lab.cli(laptop, 'status')).out).not.toContain(TOLD)
    })

    it('each choice is followed through the folders that were moved since it was made', async () => {
        const {studio, laptop} = await apart(holdOnly('Drums'), [holdOnly('Bass')], isOlderHigher, KEYS,
            studio => doOn(studio, {kind: 'move', from: 'Drums', to: 'Beats'}))
        // One more, which neither choice had seen.
        await doOn(studio, {kind: 'move', from: 'Bass', to: 'Low'})
        await lab.sync(studio)
        const held = onlyHeld(['Beats', 'Low'])
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(report.unsettledRules).toEqual(held)
        expect(await heldBy(laptop, laptop, studio)).toEqual([held, held])
        expect(laptop.snapshot()).toEqual({'Beats/kick.wav': 'kick', 'Beats/snare.wav': 'snare', 'Low/sub.wav': 'sub'})
        expect((await lab.cli(laptop, 'status')).out).toMatch(/stand side by side[^]*everything else: not held\n {4}Beats: held\n {4}Low: held/)
    })

    it('all can be held again though one of the choices has no rules, and only then it can become an archive', async () => {
        const {studio, laptop} = await apart(release('Drums'), [release('Bass'), hold('')], isOlderHigher)
        expect(await lab.sync(laptop)).toMatchObject({unsettledRules: []})
        expect(await (await laptop.open()).holding()).toEqual([])
        const refused = await lab.cli(laptop, 'machine', '--archive')
        expect([refused.code, refused.err]).toEqual([1, expect.stringContaining('sample-library hold ')])
        expect((await lab.cli(laptop, 'hold', laptop.folder)).code).toBe(0)
        expect((await statusOf(laptop)).unsettledRules).toBeNull()
        await setArchive(laptop, true)
        expect((await lab.sync(laptop)).unsettledRules).toBeNull()
        expectDone(await lab.sync(studio))
        expect(await heldBy(laptop, laptop, studio)).toEqual([[], []])
        expect(laptop.snapshot()).toEqual(FILES)
    })
})

it.each<[string, Operation, Rules]>([
    ['hold', hold('Keys'), onlyHeld(['Drums', 'Bass', 'Keys'])], ['hold of what is held already', hold('Bass'), onlyHeld(['Drums', 'Bass'])],
    ['hold --only', holdOnly('Bass'), onlyHeld(['Bass'])], ['release', release('Drums'), onlyHeld(['Bass'])],
])('one %s starts from what both hold and settles it on all machines', async (_, operation, expected) => {
    const {studio, laptop} = await apart(holdOnly('Drums'), [holdOnly('Bass')], true, KEYS)
    expect((await lab.sync(laptop)).unsettledRules).toEqual(onlyHeld(['Drums', 'Bass']))
    const change = await doOn(laptop, operation)
    expect((await statusOf(laptop)).unsettledRules).toBeNull()
    const reports = [await lab.sync(laptop), await lab.sync(studio), await lab.sync(laptop)]
    expect(reports.map(({unsettledRules}) => unsettledRules)).toEqual([null, null, null])
    expect(await heldBy(laptop, laptop, studio)).toEqual([expected, expected])
    if (operation.kind === 'hold' && operation.folders[0] === 'Bass' && !operation.only) {
        expect((await lab.cli(laptop, 'undo', change)).err).toContain('nothing to reverse')
    }
})

it('the same choice made twice leaves nothing to settle', async () => {
    const {laptop} = await apart(release('Drums'), [release('Drums')], true)
    expect(await lab.sync(laptop)).toMatchObject({unsettledRules: null})
    expect(laptop.snapshot()).toEqual({'Bass/sub.wav': 'sub'})
})
