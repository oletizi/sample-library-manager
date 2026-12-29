/** The part of the sync measurement in which two machines have the library with all its files. */
import {mkdir} from "node:fs/promises"
import {initLibrary, SampleLibrary, SyncReport} from "@/main"
import {BIG_FOLDER, differences, Expected, FILE_SIZE, invent, writeInvented} from "./invented"
import {historyDifference, Machines} from "./machines"
import {Report, unequal} from "./report"
import {Options} from "./script"

/** Above these many seconds the plan wants the result looked at. */
const IDLE_SYNC_LIMIT = 60
const STATUS_LIMIT = 10
const MOVED_FOLDER = 'Beat Machines'

/** What a sync is to tell in which everything was done with so many machines, and no audio had to move. */
export function syncDifference({affected, machines, missing, missingOldVersions, kept, damagedList}: SyncReport, wanted: number,
    known: number): string | null {
    return unequal(
        [affected, missing.length, missingOldVersions.length, kept.length, damagedList, machines.map(
            ({problem, received, delivered, audioFetched, audioSent, audioUnconfirmed}) =>
                [problem, received, delivered, audioFetched, audioSent, audioUnconfirmed])],
        [wanted, 0, 0, 0, null, Array.from({length: known}, () => [null, true, true, 0, 0, 0])])
}

const moved = (expected: Expected): Expected => new Map([...expected].map(([name, content]) =>
    [name.startsWith(`${BIG_FOLDER}/`) ? `${MOVED_FOLDER}${name.slice(BIG_FOLDER.length)}` : name, content]))

export async function measureSync(machines: Machines, {count, seed}: Options, {step, compare, verdict}: Report): Promise<void> {
    const [studio, laptop] = [await machines.machine('studio'), await machines.machine('laptop')]
    const expected = invent(seed, count)
    const inBigFolder = [...expected.keys()].filter(name => name.startsWith(`${BIG_FOLDER}/`)).length
    await mkdir(studio.folder)
    await writeInvented(studio.folder, seed, expected, () => undefined)
    await step('sync: init', () => initLibrary(studio.folder, {machineName: 'studio', acceptDoubleSpace: true}, machines.deps),
        () => `${count} samples`)
    await step('sync: copy the machine (not the library)', () => machines.copy(studio, laptop), () => 'copied')
    const [theirs, ours] = [await studio.open(), await laptop.open()]

    const syncing = (name: string, library: SampleLibrary, known: number, affected: number, limit?: number): Promise<SyncReport> =>
        step(name, () => library.sync(), report => `${report.affected} samples changed, ${verdict(name, syncDifference(report, affected, known))}`, limit)
    const statusOf = (name: string, notArchived: number | undefined): Promise<unknown> =>
        step(name, () => ours.status(), ({samples, bytes, pending, waiting, scan, sharing}) => verdict(name, unequal(
            [samples, bytes, pending, waiting.length, scan.edited.length, scan.unknown.length, scan.missing.length,
                sharing.unsent, sharing.notArchived?.length, sharing.missing.length, sharing.machines.length],
            [count, count * FILE_SIZE, false, 0, 0, 0, 0, 0, notArchived, 0, 1])), STATUS_LIMIT)
    const alike = (when: string): Promise<void> =>
        compare(`compare the histories ${when}`, () => historyDifference(studio, laptop))

    await step('connect', () => ours.connect(studio.peer), ({machine}) => verdict('connect', unequal(machine.name, 'studio')))
    await syncing('first sync, both alike', ours, 1, 0)
    await syncing('sync with nothing to do', ours, 1, 0, IDLE_SYNC_LIMIT)
    await statusOf('status, another machine known', undefined)

    await theirs.setArchive(true)
    await syncing('first sync with an archive, both alike', ours, 1, 0)
    await syncing('sync with nothing to do, with an archive', ours, 1, 0, IDLE_SYNC_LIMIT)
    await statusOf('status, an archive known', 0)
    await alike('after nothing was to be done')

    const move = await theirs.apply(await theirs.plan({kind: 'move', from: BIG_FOLDER, to: MOVED_FOLDER}))
    await syncing('sync after the other machine moved 70%', ours, 1, inBigFolder)
    await compare('compare the folder after that sync', () => differences(laptop.folder, seed, moved(expected)))
    await alike('after that sync')

    await ours.apply(await ours.plan({kind: 'undo', change: move.change}))
    await syncing('sync that sends such a move', ours, 1, 0)
    // It knows no machine that it could ask, and merges what was sent to it.
    await syncing('the other machine takes that in with its own sync', theirs, 0, inBigFolder)
    await alike('after that')
    for (const machine of [studio, laptop]) {
        await compare(`compare the folder of the ${machine.name} at the end`, () => differences(machine.folder, seed, expected))
    }
}
