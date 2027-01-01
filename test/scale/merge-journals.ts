/** The parts of the merge measurement that have journals only: records without any audio or folder. */
import path from "node:path"
import {isDeepStrictEqual} from "node:util"
import {GitJournal} from "@/manager/journal/git-journal"
import {mergeHistory} from "@/manager/merge/history-merger"
import {CommandRunner} from "@/manager/process"
import {SampleId, SampleRecord} from "@/manager/types"
import {BIG_FOLDER} from "./invented"
import {change, contentOf, copyStation, inventRecords, mergeOneWay, meta, startStation, Station} from "./invented-journals"
import {Report, unequal} from "./report"
import {Options} from "./script"

export const MERGE_LIMIT = 60
export const CHANGE_LIMIT = 15

const MOVED_FOLDER = 'Beat Machines'
const DELETED_FOLDER = 'Field Recordings'
const ONE_WAY = {conflicts: 500, merges: 400}

const under = (folder: string) => ({path: name}: SampleRecord): boolean => name.startsWith(`${folder}/`)

/** How many samples are edited, and how many moved apart: fewer in a small library. */
export const someOf = (count: number, most: number): number => Math.min(most, Math.ceil(count / 20))

/** The first sample that one journal has otherwise than another, or null. */
async function journalDifference(a: GitJournal, b: GitJournal): Promise<string | null> {
    for (const read of [(journal: GitJournal) => journal.records(), (journal: GitJournal) => journal.conflicts()]) {
        const [some, others]: ReadonlyMap<SampleId, unknown>[] = [await read(a), await read(b)]
        const id = [...new Set([...some.keys(), ...others.keys()])]
            .find(key => !isDeepStrictEqual(some.get(key), others.get(key)))
        if (id !== undefined) {
            return `${id} is ${JSON.stringify(some.get(id))} in one and ${JSON.stringify(others.get(id))} in the other`
        }
    }
    return null
}

/** What each sample is to be after the merge. */
interface Wanted {
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    /** The samples that both machines moved. */
    readonly movedTwice: ReadonlySet<SampleId>
}

async function mergedDifference({journal}: Station, {records, movedTwice}: Wanted): Promise<string | null> {
    const [found, conflicts] = [await journal.records(), await journal.conflicts()]
    const wrong = [...records.values()].find(record => !isDeepStrictEqual(found.get(record.id), record))
    if (wrong !== undefined) {
        return `found ${JSON.stringify(found.get(wrong.id))}, wanted ${JSON.stringify(wrong)}`
    }
    const isConflicted = [...movedTwice].every(id => conflicts.get(id)?.path?.length === 2)
    return unequal([found.size, conflicts.size, isConflicted], [records.size, movedTwice.size, true])
}

/** Two machines change one library, and each takes in what the other did. */
export async function measureMerge(root: string, {count, seed}: Options, runner: CommandRunner,
    report: Report): Promise<void> {
    const {step, compare, verdict} = report
    const all = inventRecords(seed, count)
    const start = await step('merge: make the journal', () => startStation(runner, path.join(root, 'start'), all),
        () => `${count} samples`)
    const [ours, theirs] = [await copyStation(runner, start.dir, path.join(root, 'ours')),
        await copyStation(runner, start.dir, path.join(root, 'theirs'))]

    const inBigFolder = all.filter(under(BIG_FOLDER))
    const moved = inBigFolder.map(record => ({...record, path: `${MOVED_FOLDER}${record.path.slice(BIG_FOLDER.length)}`}))
    const some = someOf(count, 1000)
    const edited = inBigFolder.slice(0, some).map(record => ({...record, content: contentOf(`edit ${record.id}`)}))
    const movedAway = inBigFolder.slice(some, 2 * some).map((record, n) => ({...record, path: `Elsewhere/${n}.wav`}))
    const deleted = all.filter(under(DELETED_FOLDER)).map(record => ({...record, deleted: true}))
    await step('ordinary change without conflicts: move a folder', () => change(ours, 'move', moved, {from: BIG_FOLDER, to: MOVED_FOLDER}),
        ({records}) => `${records.length} samples`, CHANGE_LIMIT)
    await step('ordinary change without conflicts: edit, move apart and delete',
        () => change(theirs, 'edit', [...edited, ...movedAway, ...deleted]),
        ({records}) => `${edited.length} edited, ${movedAway.length} moved, ${deleted.length} deleted, ` + verdict(
            'changed by theirs', unequal(records.length, edited.length + movedAway.length + deleted.length)), CHANGE_LIMIT)
    // The other way round, each has what it had before either took anything in.
    const [oursBefore, theirsBefore] = [await copyStation(runner, ours.dir, path.join(root, 'ours-before')),
        await copyStation(runner, theirs.dir, path.join(root, 'theirs-before'))]

    const wanted = new Map(all.map(record => [record.id, record]))
    for (const record of [...moved, ...deleted]) {
        wanted.set(record.id, record)
    }
    const alter = (id: SampleId, altered: (record: SampleRecord) => SampleRecord): void => {
        const record = wanted.get(id)
        if (record === undefined) {
            throw new Error(`There is no sample ${id}`)
        }
        wanted.set(id, altered(record))
    }
    edited.forEach(({id, content}) => alter(id, record => ({...record, content})))
    // Of two places, that which comes first is shown.
    movedAway.forEach(({id, path: other}) => alter(id, record => other < record.path ? {...record, path: other} : record))
    const movedTwice = new Set(movedAway.map(({id}) => id))

    const merge = async (into: Station, from: Station, name: string): Promise<void> => {
        const other = await step(`${name}: receive`, () => into.journal.receive({kind: 'folder', folder: from.dir}, from.id), () => 'received',
            MERGE_LIMIT)
        await step(`${name}: mergeHistory`, () => mergeHistory(into.journal, other, meta(into, 'merge', 'Merge')),
            ({result}) => verdict(name, unequal(result, 'merged')), MERGE_LIMIT)
    }
    await merge(ours, theirs, 'merge into the machine that moved the folder')
    await compare('compare with what was expected', () => mergedDifference(ours, {records: wanted, movedTwice}))
    await merge(theirsBefore, oursBefore, 'merge the other way')
    await compare('compare every record and entry of both', () => journalDifference(ours.journal, theirsBefore.journal))

    const conflicts = `ordinary change with ${movedAway.length} conflicts`
    const other = moved[moved.length - 1]
    await step(`${conflicts}: edit one sample`,
        () => change(ours, 'edit', [{...other, content: contentOf('one more edit')}]),
        ({records}) => verdict('one more edit', unequal(records.length, 1)), CHANGE_LIMIT)
    const back = [...(await ours.journal.records()).values()].filter(under(MOVED_FOLDER))
        .map(record => ({...record, path: `${BIG_FOLDER}${record.path.slice(MOVED_FOLDER.length)}`}))
    await step(`${conflicts}: move a folder`, () => change(ours, 'move', back, {from: MOVED_FOLDER, to: BIG_FOLDER}),
        ({records}) => `${records.length} samples`, CHANGE_LIMIT)
    await step('look for problems in the journal', () => ours.journal.problems(),
        found => verdict('problems', unequal(found, [])))
}

/** A machine receives a history of many merges that never went back to the other one. */
export async function measureOneWay(root: string, {count, seed}: Options, runner: CommandRunner,
    {step, verdict}: Report): Promise<void> {
    const all = inventRecords(seed, count)
    const start = await startStation(runner, path.join(root, 'one-way-start'), all)
    const [ours, theirs, third] = [
        await copyStation(runner, start.dir, path.join(root, 'one-way-ours')),
        await copyStation(runner, start.dir, path.join(root, 'one-way-theirs')),
        await copyStation(runner, start.dir, path.join(root, 'one-way-third')),
    ]
    const conflicts = someOf(count, ONE_WAY.conflicts)
    const merges = someOf(count, ONE_WAY.merges)
    const head = await step('one-way merges: make them', () => mergeOneWay(runner, ours, theirs, all, {conflicts, merges}),
        () => `${conflicts} open conflicts, ${merges} merges after them`)
    await step('one-way merges: receive', () => third.journal.receive({kind: 'folder', folder: ours.dir}, ours.id),
        received => verdict('one-way merges', unequal(received, head)), MERGE_LIMIT)
}
