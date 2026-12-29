/** The parts of the sync measurement in which a machine joins: without any audio, and with files. */
import {mkdir} from "node:fs/promises"
import path from "node:path"
import {createCommandRunner, initLibrary, Joined, joinLibrary, JoinOptions} from "@/main"
import {saveState} from "@/manager/folder-state"
import {layoutFor} from "@/manager/layout"
import {saveMachine} from "@/manager/machine-file"
import {differences, differingNames, Expected, invent, writeInvented} from "./invented"
import {inventRecords, startStation} from "./invented-journals"
import {historyDifference, Machine, Machines} from "./machines"
import {Report, unequal} from "./report"
import {Options} from "./script"

/** One in so many samples is not in the older copy, or has other audio there. */
const NOT_IN_OLD_COPY = 10

const audioIn = (files: Expected): number => new Set(files.values()).size

function join(machines: Machines, from: Machine, to: Machine, options: Partial<JoinOptions> = {}): Promise<Joined> {
    return joinLibrary(from.peer, to.folder, {machineName: to.name, acceptDoubleSpace: true, ...options}, machines.deps)
}

/** The other machine has only the history. So the times are those of the history and the records, and of asking for all audio. */
export async function measureHistory(machines: Machines, {count, seed}: Options, {step, compare, verdict}: Report): Promise<void> {
    const [empty, visitor] = [await machines.machine('empty'), await machines.machine('visitor')]
    const layout = layoutFor(empty.folder)
    await mkdir(layout.folder)
    await mkdir(layout.data)
    const records = inventRecords(seed, count)
    const {id, name} = await step('history: make the journal', () => startStation(createCommandRunner(), layout.journal, records),
        () => `${count} samples`)
    await saveMachine(layout.machine, {version: 2, id, name, sharesBlocks: true, archive: false})
    await saveState(layout.state, {applied: null, entries: new Map()})

    const {library} = await step('join without audio', () => join(machines, empty, visitor), ({samples, report}) =>
        `${report.missing.length} without audio, ${verdict('join without audio', unequal(
            [samples, report.affected, report.kept.length, report.machines.map(({reached, problem, received}) => [reached, problem, received])],
            [count, 0, 0, [[true, null, true]]]) ?? differingNames(report.missing, records.map(record => record.path)))}`)
    await compare('compare the samples after joining', async () =>
        differingNames((await library.list()).map(record => `${record.id} ${record.path} ${record.content.hash}`),
            records.map(record => `${record.id} ${record.path} ${record.content.hash}`)))
    await compare('compare the histories after joining', () => historyDifference(empty, visitor))
}

export async function measureJoin(machines: Machines, {count, seed}: Options, {step, compare, verdict}: Report): Promise<void> {
    const [host, guest, returner] = [await machines.machine('host'), await machines.machine('guest'), await machines.machine('returner')]
    const expected = invent(seed, count)
    await mkdir(host.folder)
    await writeInvented(host.folder, seed, expected, () => undefined)
    await step('join: init', () => initLibrary(host.folder, {machineName: 'host', acceptDoubleSpace: true}, machines.deps),
        () => `${count} samples`)
    const old = path.join(path.dirname(returner.folder), 'Old samples')
    const inOld: Expected = new Map([...expected].filter((_, index) => index % NOT_IN_OLD_COPY !== 0))
    await mkdir(old)
    await writeInvented(old, seed, inOld, () => undefined)

    const joining = async (title: string, to: Machine, taken: number | undefined, options?: Partial<JoinOptions>): Promise<void> => {
        await step(title, () => join(machines, host, to, options), ({samples, report, taken: found}) => {
            const fetched = report.machines.map(({problem, audioFetched}) => [problem, audioFetched])
            return `${JSON.stringify(fetched)} fetched, ${verdict(title, unequal(
                [samples, report.affected, report.missing.length, report.kept.length, found?.files, fetched],
                [count, count, 0, 0, taken, [[null, audioIn(expected) - (taken ?? 0)]]]))}`
        })
        await compare(`${title}: compare the folder`, () => differences(to.folder, seed, expected))
        await compare(`${title}: compare the histories`, () => historyDifference(host, to))
    }
    await joining('join, all audio fetched', guest, undefined)
    await joining('join with --audio-from', returner, audioIn(inOld), {audioFrom: old})
    await compare('compare the older copy', () => differences(old, seed, inOld))
}
