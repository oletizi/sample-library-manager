/** The part of the merge measurement that has a library with files, whose folder shows the conflicts. */
import {createHash} from "node:crypto"
import {mkdir, utimes, writeFile} from "node:fs/promises"
import path from "node:path"
import {ApplyResult, DEFAULT_SETTLE_MS, Followed, initLibrary, LibraryDeps, Operation, openLibrary} from "@/main"
import {layoutFor} from "@/manager/layout"
import {conflictName} from "@/manager/merge/conflict-names"
import {CommandRunner} from "@/manager/process"
import {bytesOf, differences, FILE_SIZE, invent, writeInvented} from "./invented"
import {change, copyStation} from "./invented-journals"
import {CHANGE_LIMIT, someOf} from "./merge-journals"
import {Report, say, unequal} from "./report"
import {Options} from "./script"

const STATUS_LIMIT = 10
const MOST_CONFLICTS = 500

const secondsSince = (from: bigint): string => (Number(process.hrtime.bigint() - from) / 1e9).toFixed(2)
const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** Two machines edit the same samples. The other one's audio is there already, as `sync` will bring it before a merge. */
export async function measureLibrary(root: string, {count, seed}: Options, runner: CommandRunner,
    report: Report): Promise<void> {
    const {step, compare, verdict} = report
    const folder = path.join(root, 'Samples')
    const expected = invent(seed, count)
    /** Says when each step of a change is done, so that the progress shows where its time goes. */
    let begun = process.hrtime.bigint()
    const onStep = (name: string): void => say(`  ${name} after ${secondsSince(begun)} s`)
    const deps: LibraryDeps = {runner, now: () => new Date(), settleMs: DEFAULT_SETTLE_MS, onStep, ssh: ['ssh']}
    await mkdir(folder)
    await writeInvented(folder, seed, expected, () => undefined)
    await step('library: init', () => initLibrary(folder, {machineName: 'scale', acceptDoubleSpace: true}, deps),
        () => `${count} samples`)
    const library = await openLibrary(folder, deps)
    const isDone = (name: string) => ({skipped, kept, missing}: Followed): string =>
        verdict(name, unequal([skipped.length, kept.length, missing.length], [0, 0, 0]))
    const carryOut = (name: string, operation: Operation, limit?: number): Promise<ApplyResult> =>
        step(`${name}: both`, async () => {
            const plan = await step(`${name}: plan`, () => library.plan(operation), () => 'planned')
            begun = process.hrtime.bigint()
            return step(`${name}: apply`, () => library.apply(plan), isDone(name))
        }, isDone(name), limit)
    const contentAt = (name: string): number => {
        const content = expected.get(name)
        if (content === undefined) {
            throw new Error(`There is no sample ${name}`)
        }
        return content
    }
    const moveOne = async (name: string, from: string, to: string): Promise<void> => {
        await carryOut(`${name}: move one sample`, {kind: 'move', from, to}, CHANGE_LIMIT)
        expected.set(to, contentAt(from))
        expected.delete(from)
    }
    const names = [...expected.keys()]
    await moveOne('library without conflicts', names[names.length - 1], 'Moved.wav')

    const other = await copyStation(runner, layoutFor(folder).journal, path.join(root, 'other'))

    // The other machine gives each of these the content of a sample that is not among them, and so is in the store.
    const some = someOf(count, MOST_CONFLICTS)
    const anHourAgo = new Date(Date.now() - 3600_000)
    const records = new Map((await library.list()).map(record => [record.path, record]))
    const theirs = names.slice(0, some).map((name, n) => {
        const [record, from] = [records.get(name), records.get(names[some + n])]
        if (record === undefined || from === undefined) {
            throw new Error(`There is no sample ${name}`)
        }
        return {...record, content: from.content}
    })
    await change(other, 'edit', theirs)
    for (const [n, name] of names.slice(0, some).entries()) {
        const [mine, taken] = [count + n, contentAt(names[some + n])]
        await writeFile(path.join(folder, name), bytesOf(seed, mine))
        await utimes(path.join(folder, name), anHourAgo, anHourAgo)
        // The content whose hash comes first keeps the name.
        const [first, second] = [mine, taken].map(content => ({content, hash: hashOf(bytesOf(seed, content))}))
            .sort((a, b) => a.hash < b.hash ? -1 : 1)
        expected.set(name, first.content)
        expected.set(conflictName(name, second.hash.slice(0, 8)), second.content)
    }

    await carryOut(`library: record ${some} edits`, {kind: 'record'})
    begun = process.hrtime.bigint()
    await step('library: merge', () => library.mergeFrom(other.dir, other.id), result =>
        `${result.merged}, ${isDone('library: merge')(result)}`)
    const conflicts = `library with ${some} conflicts`
    await step(`${conflicts}: status`, () => library.status(), ({samples, bytes, waiting, conflicts: found, scan}) =>
        verdict('status', unequal(
            [samples, bytes, waiting.length, found.length, scan.edited.length, scan.unknown.length, scan.missing.length],
            [expected.size, expected.size * FILE_SIZE, 0, some, 0, 0, 0])), STATUS_LIMIT)
    await moveOne(conflicts, 'Moved.wav', 'Moved again.wav')
    await step(`${conflicts}: check`, () => library.check(), ({ok, edited, absent, waiting}) =>
        `ok ${ok}, ${verdict('check', unequal([ok, edited.length, absent.length, waiting.length], [true, 0, 0, 0]))}`)
    await compare('compare the folder', () => differences(folder, seed, expected))
}
