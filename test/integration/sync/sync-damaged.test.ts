/** Stored audio of this machine that is damaged with its size kept, so that only reading it tells. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SyncReport} from "@/manager/sync/types"
import {Operation} from "@/manager/types"
import {runner} from "../manager/library-lab"
import {edit} from "../manager/twin-lab"
import {incomingOf, overwrite, put, storedAt} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {add, ALL_DONE, createSyncLab, doOn, expectDone, expectSame, FILES, KICK, lose, outcomeOf, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

const AGAIN = 'Hats/again.wav'
const DAMAGED = '#ick'

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const damage = (machine: LabMachine): void => overwrite(storedAt(machine, 'kick'), DAMAGED)
const storedKick = (machine: LabMachine): string => fs.readFileSync(storedAt(machine, 'kick'), 'utf8')

/** What the store has kept beside the good copy. */
const keptBeside = (machine: LabMachine): readonly string[] => {
    const dir = path.dirname(storedAt(machine, 'kick'))
    return fs.readdirSync(dir).filter(name => name.includes('.damaged-')).map(name => fs.readFileSync(path.join(dir, name), 'utf8'))
}

async function syncByProgram(machine: LabMachine, ...words: readonly string[]): Promise<{code: number; report: SyncReport}> {
    const {code, out} = await lab.cli(machine, 'sync', '--json', ...words)
    const report: SyncReport = JSON.parse(out)
    return {code, report}
}

/** The studio has a second sample with the audio that is damaged on the laptop. */
async function given(): Promise<{studio: LabMachine; laptop: LabMachine}> {
    const pair = await lab.pair()
    await add(pair.studio, AGAIN, 'kick')
    damage(pair.laptop)
    return pair
}

describe('a sync that needs audio whose stored copy here is damaged', () => {
    test('fetches it and puts the sample in place, all at once, and keeps the damaged file beside', async () => {
        const {studio, laptop} = await given()
        const report = await lab.sync(laptop)
        expectDone(report)
        expect([report.affected, outcomeOf(report, studio).audioFetched]).toEqual([1, 1])
        await expectSame({...FILES, [AGAIN]: 'kick'}, laptop, studio)
        expect([storedKick(laptop), keptBeside(laptop)]).toEqual(['kick', [DAMAGED]])
        const next = await lab.sync(laptop)
        expectDone(next)
        expect([next.affected, outcomeOf(next, studio).audioFetched]).toEqual([0, 0])
    })

    test('names the sample and exits with 4 if nobody has it, leaves the damaged file, and tries again each time', async () => {
        const {studio, laptop} = await given()
        lose(studio, 'kick')
        laptop.remove('Drums/snare.wav')
        for (const time of [1, 2]) {
            const {code, report} = await syncByProgram(laptop)
            expect({time, code, missing: report.missing, kept: report.kept}).toEqual({time, code: 4, missing: [KICK, AGAIN], kept: []})
            expect(outcomeOf(report, studio)).toMatchObject(ALL_DONE)
            expect([storedKick(laptop), keptBeside(laptop)]).toEqual([DAMAGED, []])
        }
        // The first one followed a change. The second had nothing to do, so it left the folder alone.
        laptop.remove('Bass/sub.wav')
        await syncByProgram(laptop)
        expect(fs.existsSync(path.join(laptop.folder, 'Bass/sub.wav'))).toBe(false)
        put(studio, ['kick'])
        const {code, report} = await syncByProgram(laptop)
        expect([code, report.missing, report.affected]).toEqual([0, [], 2])
        expect(laptop.read(AGAIN)).toBe('kick')
    })

    test('names it also if the copy of the other machine is damaged too, and takes it from a third that has it whole', async () => {
        const {studio, laptop} = await given()
        damage(studio)
        const {code, report} = await syncByProgram(laptop)
        expect([code, report.missing]).toEqual([4, [KICK, AGAIN]])
        expect(outcomeOf(report, studio).problem).toMatch(/there.*sample-library check/)
        expect([storedKick(laptop), keptBeside(laptop), incomingOf(laptop)]).toEqual([DAMAGED, [], []])

        const attic = lab.twin(studio, 'attic')
        put(attic, [])
        overwrite(storedAt(attic, 'kick'), 'kick')
        await lab.connect(laptop, attic)
        expect((await lab.sync(laptop)).missing).toEqual([])
        expect([storedKick(laptop), laptop.read(AGAIN)]).toEqual(['kick', 'kick'])
    })

    test.each<[string, (from: LabMachine) => Promise<unknown>, Record<string, string>]>([
        ['deleted', studio => doOn(studio, {kind: 'delete', path: KICK}), {}],
        ['replaced', studio => edit(studio, KICK, 'louder'), {[KICK]: 'louder'}],
    ])('a sample that the other machine has %s goes once there is a sound copy, and nothing is told as kept', async (_, change, left) => {
        const {studio, laptop} = await lab.pair()
        await change(studio)
        damage(laptop)
        expectDone(await lab.sync(laptop))
        const {[KICK]: _kick, ...others} = FILES
        await expectSame({...others, ...left}, laptop, studio)
        expect([storedKick(laptop), keptBeside(laptop)]).toEqual(['kick', [DAMAGED]])
    })

    test('the file of a deleted sample stays if it is the last sound copy, and that is told', async () => {
        const {studio, laptop} = await lab.pair()
        await doOn(studio, {kind: 'delete', path: KICK})
        lose(studio, 'kick')
        damage(laptop)
        const {code, report} = await syncByProgram(laptop)
        expect([code, report.kept, report.missing, report.missingOldVersions]).toEqual([4, [KICK], [], [path.basename(storedAt(laptop, 'kick'))]])
        expect([laptop.read(KICK), storedKick(laptop)]).toEqual(['kick', DAMAGED])
    })

    test.each<[string, Operation | null]>([
        ['deleted', {kind: 'delete', path: AGAIN}], ['moved', {kind: 'move', from: AGAIN, to: 'Hats/moved.wav'}], ['replaced', null],
    ])('the sample is %s here while its audio is fetched', async (_, operation) => {
        const {studio, laptop} = await given()
        let times = 0
        const meanwhile: CommandRunner = {
            async run(command, args, options) {
                if (command === 'rsync' && times++ === 0) {
                    await (operation === null ? edit(laptop, 'Drums/snare.wav', 'kick') : doOn(laptop, operation))
                }
                return runner.run(command, args, options)
            },
        }
        const report = await lab.sync(laptop, {}, {runner: meanwhile})
        expect([times > 0, report.missing, report.kept]).toEqual([true, [], []])
        expectDone(await lab.sync(laptop))
        await lab.sync(studio)
        await expectSame({
            ...FILES, ...operation === null ? {'Drums/snare.wav': 'kick', [AGAIN]: 'kick'}
                : operation.kind === 'move' ? {'Hats/moved.wav': 'kick'} : {},
        }, laptop, studio)
        expect(storedKick(laptop)).toBe('kick')
    })
})

describe('damage that check has found', () => {
    test('says what to do; the next sync mends it, though every file in the folder is right', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(laptop, KICK, 'louder')
        await lab.sync(laptop)
        damage(laptop)
        const {code, out} = await lab.cli(laptop, 'check')
        expect([code, out]).toEqual([1, expect.stringMatching(/damaged.*sample-library sync.*sample-library import <old folder>/s)])
        const report = await lab.sync(laptop)
        expectDone(report)
        expect(outcomeOf(report, studio).audioFetched).toBe(1)
        expect(await (await laptop.open()).check()).toMatchObject({ok: true, damaged: []})
        expect(outcomeOf(await lab.sync(laptop), studio).audioFetched).toBe(0)
    })

    test('a machine that connects to nobody gets it from one that connects to it', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        await lab.connect(studio, laptop)
        await add(studio, AGAIN, 'kick')
        damage(laptop)
        await lab.sync(studio)
        const {code, report} = await syncByProgram(laptop)
        expect([code, report.missing]).toEqual([4, [KICK, AGAIN]])
        expect(outcomeOf(await lab.sync(studio), laptop).audioSent).toBe(1)
        expectDone(await lab.sync(laptop))
        await expectSame({...FILES, [AGAIN]: 'kick'}, laptop, studio)
    })

    test('what a send has shown to be damaged is fetched by the next sync', async () => {
        const {studio, laptop} = await lab.pair()
        const attic = lab.twin(studio, 'attic')
        await add(laptop, AGAIN, 'closed')
        put(attic, ['closed'])
        overwrite(storedAt(laptop, 'closed'), '#losed')
        expect(outcomeOf(await lab.sync(laptop), studio).problem).toMatch(/this machine.*sample-library check/)
        await lab.connect(laptop, attic)
        expectDone(await lab.sync(laptop))
        expect(studio.isStored('closed')).toBe(true)
    })
})
