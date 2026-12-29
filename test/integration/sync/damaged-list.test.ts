/** The list of stored audio that was found damaged is only a memory: whatever becomes of it, nothing else may stop or get lost. */
import fs from "node:fs"
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {noteDamage} from "@/manager/damaged-audio"
import {CommandRunner} from "@/manager/process"
import {runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {edit} from "../manager/twin-lab"
import {overwrite, storedAt} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {add, createSyncLab, KICK, lose, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

const CLOSED = 'Hats/closed.wav'

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const listOf = (machine: LabMachine): string => path.join(machine.data, 'damaged-audio')
const damage = (machine: LabMachine): void => overwrite(storedAt(machine, 'kick'), '#ick')

const SPOILED: readonly [string, (file: string) => void][] = [
    ['has bad content', file => fs.writeFileSync(file, 'no hash\n')],
    ['has a line that is cut off', file => fs.writeFileSync(file, `${hashOf('snare')}\n${hashOf('kick').slice(0, 20)}`)],
    ['cannot be read', file => {
        fs.writeFileSync(file, `${hashOf('kick')}\n`)
        fs.chmodSync(file, 0)
    }],
    ['is a folder', file => fs.mkdirSync(file)],
]

describe.each(SPOILED)('a list that %s', (what, spoil) => {
    const isFolder = what === 'is a folder'

    test('check gives all that it has found, and makes a new list or says that it cannot', async () => {
        const {laptop} = await lab.pair()
        damage(laptop)
        lose(laptop, 'snare')
        spoil(listOf(laptop))
        const {code, out} = await lab.cli(laptop, 'check')
        expect([code, out]).toEqual([1, expect.stringContaining(listOf(laptop))])
        expect(out).toMatch(/Stored audio that is missing \(1\)/)
        expect(out).toMatch(/Stored audio that is damaged/)
        expect(out).toContain(hashOf('kick'))
        expect(out).toMatch(isFolder ? /could not be written.*sample-library check/ : /could not be read.*made anew/)
        const again = await lab.cli(laptop, 'check')
        expect([again.code, again.out.includes(listOf(laptop))]).toEqual([1, isFolder])
        if (!isFolder) {
            expect(fs.readFileSync(listOf(laptop), 'utf8')).toBe(`${hashOf('kick')}\n`)
        }
    })

    test('check, status and sync exit with 0 if nothing else is wrong, and tell of it; sync leaves it to check', async () => {
        const {studio, laptop} = await lab.pair()
        await add(studio, CLOSED, 'closed')
        spoil(listOf(laptop))
        const told = {code: 0, isTold: true, doesSayWhatToDo: true}
        for (const command of ['status', 'sync', 'sync']) {
            const {code, out} = await lab.cli(laptop, command)
            expect({command, code, isTold: out.includes(listOf(laptop)), doesSayWhatToDo: out.includes('sample-library check')})
                .toEqual({command, ...told})
        }
        expect(laptop.read(CLOSED)).toBe('closed')
        const {code, out} = await lab.cli(laptop, 'check')
        expect([code, out]).toEqual([0, expect.stringContaining(listOf(laptop))])
    })

    test('sync exits with 4 for what it really could not do', async () => {
        const {studio, laptop} = await lab.pair()
        await add(studio, CLOSED, 'closed')
        lose(studio, 'closed')
        spoil(listOf(laptop))
        const {code, out} = await lab.cli(laptop, 'sync')
        expect([code, out]).toEqual([4, expect.stringContaining(CLOSED)])
        expect(out).toContain(listOf(laptop))
    })

    test('another machine syncs with this one as ever, also if the audio that this one needs is damaged here', async () => {
        const {studio, laptop} = await lab.pair()
        await add(studio, CLOSED, 'closed')
        damage(laptop)
        spoil(listOf(laptop))
        const {code, err} = await lab.cli(studio, 'sync')
        expect([code, err]).toEqual([0, expect.not.stringMatching(/rror/)])
        expect(laptop.isStored('closed')).toBe(true)
        // What was in the list is not known, so its audio counts by name and size until check has run.
        await lab.cli(laptop, 'check')
        await lab.cli(studio, 'sync')
        expect(fs.readFileSync(storedAt(laptop, 'kick'), 'utf8')).toBe(isFolder ? '#ick' : 'kick')
    })
})

test('a list that gets bad during a sync does not take away what the sync has done', async () => {
    const {studio, laptop} = await lab.pair()
    await add(studio, CLOSED, 'closed')
    let times = 0
    const meanwhile: CommandRunner = {
        async run(command, args, options) {
            if (command === 'rsync' && times++ === 0) {
                fs.mkdirSync(listOf(laptop))
            }
            return runner.run(command, args, options)
        },
    }
    const report = await lab.sync(laptop, {}, {runner: meanwhile})
    expect(times).toBeGreaterThan(0)
    expect(report.damagedList).toContain(listOf(laptop))
    expect(laptop.read(CLOSED)).toBe('closed')
})

test('an archive does not call archived what it knows is damaged in its own store', async () => {
    const {studio, laptop} = await lab.pair()
    await (await studio.open()).setArchive(true)
    await edit(studio, KICK, 'louder')
    await lab.sync(studio)
    await lab.sync(laptop)
    const notArchived = async () => (await (await studio.open()).status()).sharing.notArchived
    damage(studio)
    expect(await notArchived()).toEqual([])
    await lab.cli(studio, 'check')
    expect(await notArchived()).toEqual([KICK])
    expect((await lab.cli(studio, 'sync')).code).toBe(0)
    expect(await notArchived()).toEqual([])
})

describe('noting what was found', () => {
    const [ours, theirs, mended] = ['ours', 'theirs', 'mended'].map(hashOf)
    const reading = (work: () => Promise<unknown>): Pick<BlobStore, 'condition'> => {
        let isFirst = true
        return {
            async condition(hash) {
                if (isFirst) {
                    isFirst = false
                    await work()
                }
                return hash === mended ? 'sound' : 'damaged'
            },
        }
    }
    const given = () => {
        const file = path.join(fs.mkdtempSync(path.join(lab.newcomer('notes').root, 'list-')), 'damaged-audio')
        fs.writeFileSync(file, `${mended}\n`)
        return {file, layout: {damaged: file}}
    }

    test('keeps what another command notes while the audio is read', async () => {
        const {file, layout} = given()
        const quiet = reading(async () => undefined)
        await noteDamage(layout, reading(() => noteDamage(layout, quiet, [theirs])), [ours])
        expect(fs.readFileSync(file, 'utf8')).toBe([ours, theirs].sort().map(hash => `${hash}\n`).join(''))
    })

    test('tells it if the list cannot be written, and does not fail', async () => {
        const {file, layout} = given()
        const folder = path.dirname(file)
        fs.chmodSync(folder, 0o500)
        try {
            expect(await noteDamage(layout, reading(async () => undefined), [ours])).toMatch(/could not be written.*sample-library check/)
        } finally {
            fs.chmodSync(folder, 0o700)
        }
    })
})
