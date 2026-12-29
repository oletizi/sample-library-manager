/**
 * Measures the library on invented files, never a real library:
 *
 *     npm run scale -- [--count 20000] [--dir <parent folder>] [--seed 1] [--part <one part>]
 *
 * The parts are `library`, and `skipped`, where half of the files are samples and the others are what another program left beside
 * them. With one part at a time, the memory is that of this part alone.
 *
 * Each result is printed as a row of a Markdown table as soon as it is known; progress goes to stderr. All of
 * it happens in a new folder under the system's temporary folder, or under --dir, which is removed at the end.
 * Exits 1 if anything is not as expected, 2 if it does not start.
 */
import {lstat, mkdir, utimes, writeFile} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
    ApplyResult, Change, createCommandRunner, DEFAULT_SETTLE_MS, initLibrary, LibraryDeps, openLibrary, Operation, Plan,
    SampleLibrary,
} from "@/main"
import {
    BIG_FOLDER, bytesOf, differences, differingNames, Expected, FILE_SIZE, invent, writeInvented,
} from "./invented"
import {createReport, PROGRAM_MEMORY, say, unequal} from "./report"
import {Options, runScript} from "./script"
import {measureSkipped} from "./skipped"

const MOVED_FOLDER = 'Beat Machines'
const SEARCHED = 'tôm'
const SPARE_BYTES = 1e9
/** Above these many seconds the plan wants the result looked at. */
const STATUS_LIMIT = 10
const FIND_LIMIT = 5

const report = createReport([PROGRAM_MEMORY])
const {begin, step, compare, verdict, finish} = report

function applied(what: string, affected: number): (result: ApplyResult) => string {
    return ({affected: found, skipped, kept, missing}) => `${found} samples, ${verdict(what,
        unequal([found, skipped.length, kept.length, missing.length], [affected, 0, 0, 0]))}`
}

/** Plans and applies an operation, each timed by itself. */
async function change(library: SampleLibrary, name: string, operation: Operation, affected: number):
    Promise<ApplyResult> {
    const planned = (plan: Plan): string => {
        const count = plan.deltas.length + plan.ingests.length
        return `${count} samples, ${verdict(`${name}: plan`, unequal(count, affected))}`
    }
    const plan = await step(`${name}: plan`, () => library.plan(operation), planned)
    return step(`${name}: apply`, () => library.apply(plan), applied(`${name}: apply`, affected))
}

/** Says whether there is nothing at a path, not even an empty folder. */
async function gone(name: string): Promise<string | null> {
    try {
        await lstat(name)
        return `${path.basename(name)} is still there`
    } catch (e) {
        if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
            return null
        }
        throw e
    }
}

/** Compares the folder between two changes, which is not timed, and that the folder moved from is gone. */
function compareBetween(name: string, folder: string, seed: number, expected: Expected, left: string): Promise<void> {
    return compare(name, async () => await differences(folder, seed, expected) ?? await gone(path.join(folder, left)))
}

async function measureOne(root: string, {count, seed}: Options, deps: LibraryDeps): Promise<void> {
    const folder = path.join(root, 'Samples')
    const restored = path.join(root, 'restored')
    const expected: Expected = invent(seed, count)
    const inBigFolder = [...expected.keys()].filter(name => name.startsWith(`${BIG_FOLDER}/`))
    const duplicates = expected.size - new Set(expected.values()).size
    say(`${duplicates} of the files have the content of another, and ${inBigFolder.length} are in the folder that is moved`)
    await mkdir(folder)
    const tenth = Math.ceil(count / 10)
    await step('make the files (not the library)',
        () => writeInvented(folder, seed, expected, done => {
            if (done % tenth === 0) {
                say(`  ${done} of ${count} files`)
            }
        }),
        () => `${count} files`)

    await step('init', () => initLibrary(folder, {machineName: 'scale', acceptDoubleSpace: true}, deps),
        () => `${count} samples`)
    const library = await step('open', () => openLibrary(folder, deps), () => 'opened')

    await step('status, nothing changed', () => library.status(), ({samples, bytes, pending, waiting, scan}) => {
        const {missing, edited, unknown, unsupported} = scan
        return `${samples} samples, ${verdict('status', unequal(
            [samples, bytes, pending, ...[waiting, missing, edited, unknown, unsupported].map(list => list.length)],
            [count, count * FILE_SIZE, false, 0, 0, 0, 0, 0]))}`
    }, STATUS_LIMIT)
    await step('list', () => library.list(), records => `${records.length} samples, ${verdict('list',
        differingNames(records.map(record => record.path), expected.keys()))}`)
    const wanted = [...expected.keys()].filter(name => name.toLowerCase().includes(SEARCHED))
    await step('find', () => library.find(SEARCHED), records => `${records.length} samples, ${verdict('find',
        differingNames(records.map(record => record.path), wanted))}`, FIND_LIMIT)

    const moved = await change(library, 'move', {kind: 'move', from: BIG_FOLDER, to: MOVED_FOLDER}, inBigFolder.length)
    const renamed = new Map([...expected].map(([name, content]) =>
        [name.startsWith(`${BIG_FOLDER}/`) ? `${MOVED_FOLDER}${name.slice(BIG_FOLDER.length)}` : name, content]))
    await compareBetween('compare after the move', folder, seed, renamed, BIG_FOLDER)
    await change(library, 'undo', {kind: 'undo', change: moved.change}, inBigFolder.length)
    await compareBetween('compare after the undo', folder, seed, expected, MOVED_FOLDER)

    // One file gets a content that no file had, and a time well before now, as a settled edit has.
    const [edited] = inBigFolder
    expected.set(edited, count)
    await writeFile(path.join(folder, edited), bytesOf(seed, count))
    const anHourAgo = new Date(Date.now() - 3600_000)
    await utimes(path.join(folder, edited), anHourAgo, anHourAgo)
    await change(library, 'record one edit', {kind: 'record'}, 1)

    // A library starts with an empty change of kind 'init', which concerns no folder, before the import.
    const made = ['edit', 'undo', 'move', 'init']
    const judged = (what: string, kinds: readonly string[]) => (changes: readonly Change[]): string =>
        `${changes.length} changes, ${verdict(what, unequal(changes.map(({kind}) => kind), kinds))}`
    await step('log', () => library.log(), judged('log', [...made, 'init']))
    await step('log of one folder', () => library.log({path: BIG_FOLDER}), judged('log of one folder', made))

    const [newest] = await library.log({limit: 1})
    await step('restore to a new folder', () => library.restore(newest.id, restored),
        ({written}) => `${written} files, ${verdict('restore', unequal(written, count))}`)
    await step('check', () => library.check(), ({ok, edited: changed, absent}) => {
        return `ok ${ok}, ${verdict('check', unequal([ok, changed.length, absent.length], [true, 0, 0]))}`
    })
    await step('compare the folder', () => differences(folder, seed, expected),
        difference => verdict('the folder', difference))
    await step('compare the restored folder', () => differences(restored, seed, expected),
        difference => verdict('the restored folder', difference))
}

const PARTS = {library: measureOne, skipped: measureSkipped}

async function measure(root: string, options: Options): Promise<void> {
    const deps: LibraryDeps = {
        runner: createCommandRunner(), now: () => new Date(), settleMs: DEFAULT_SETTLE_MS, onStep: () => undefined,
        ssh: ['ssh'],
    }
    process.stdout.write(`\n${options.count} files of ${FILE_SIZE} bytes. Seed ${options.seed}. Node ${process.versions.node}, `
        + `${process.platform}. Load average at the start: ${os.loadavg().map(load => load.toFixed(2)).join(', ')}.\n\n`)
    begin()
    for (const [name, part] of Object.entries(PARTS)) {
        if (options.part === undefined || options.part === name) {
            await part(root, options, deps, report)
        }
    }
    finish()
}

void runScript({
    script: __filename, args: process.argv.slice(2), parts: Object.keys(PARTS), measure,
    neededBytes: count => 6 * count * FILE_SIZE + SPARE_BYTES,
})
