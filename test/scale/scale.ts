/**
 * Measures the library on invented files, never a real library:
 *
 *     npm run scale -- [--count 20000] [--dir <parent folder>] [--seed 1]
 *
 * Each result is printed as a row of a Markdown table as soon as it is known; progress goes to stderr. All of
 * it happens in a new folder under the system's temporary folder, or under --dir, which is removed at the end.
 * Exits 1 if anything is not as expected, 2 if it does not start.
 */
import {lstat, mkdir, stat, statfs, utimes, writeFile} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {parseArgs} from "node:util"
import {
    ApplyResult, Change, createCommandRunner, DEFAULT_SETTLE_MS, initLibrary, LibraryDeps, openLibrary, Operation, Plan,
    SampleLibrary,
} from "@/main"
import {
    BIG_FOLDER, bytesOf, differences, differingNames, Expected, FILE_SIZE, invent, writeInvented,
} from "./invented"
import {cleanUpAfter, role, runAndCleanUp} from "./workspace"

const MOVED_FOLDER = 'Beat Machines'
const SEARCHED = 'tôm'
const SPARE_BYTES = 1e9
/** Above these many seconds the plan wants the result looked at. */
const STATUS_LIMIT = 10
const FIND_LIMIT = 5

class Refusal extends Error {}

interface Options {
    readonly count: number
    readonly seed: number
    readonly parent: string
}

function wholeNumber(name: string, value: string, least: number): number {
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < least) {
        throw new Refusal(`--${name} must be a whole number of at least ${least}, not ${JSON.stringify(value)}`)
    }
    return number
}

function given(args: string[]) {
    try {
        return parseArgs({args, options: {count: {type: 'string'}, seed: {type: 'string'}, dir: {type: 'string'}}})
    } catch (e) {
        throw e instanceof TypeError ? new Refusal(e.message) : e
    }
}

function options(args: string[]): Options {
    const {values} = given(args)
    return {
        // Fewer would leave some of the folders out.
        count: wholeNumber('count', values.count ?? '20000', 100),
        seed: wholeNumber('seed', values.seed ?? '1', 0),
        parent: path.resolve(values.dir ?? os.tmpdir()),
    }
}

async function requireSpace({count, parent}: Options): Promise<void> {
    if (!(await stat(parent).catch(() => null))?.isDirectory()) {
        throw new Refusal(`--dir must name a folder, and there is none at ${parent}`)
    }
    const {bavail, bsize} = await statfs(parent)
    const needed = 4 * count * FILE_SIZE + SPARE_BYTES
    if (bavail * bsize < needed) {
        const inGb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`
        throw new Refusal(`Not enough free space: ${count} files need ${inGb(needed)} free, and there are `
            + inGb(bavail * bsize))
    }
}

const say = (text: string): void => void process.stderr.write(`${text}\n`)

/** In MiB. Node gives it in kibibytes on macOS and on Linux. */
const peakMemory = (): string => (process.resourceUsage().maxRSS / 1024).toFixed(0)

const failures: string[] = []

/** Notes a comparison that failed, and says how it went. */
function verdict(what: string, difference: string | null): string {
    if (difference === null) {
        return 'as expected'
    }
    failures.push(`${what}: ${difference}`)
    return 'NOT AS EXPECTED'
}

function unequal(found: unknown, wanted: unknown): string | null {
    const [a, b] = [JSON.stringify(found), JSON.stringify(wanted)]
    return a === b ? null : `found ${a}, wanted ${b}`
}

function row(...cells: string[]): void {
    process.stdout.write(`| ${cells.join(' | ')} |\n`)
}

/** Does the work, and prints how long it took as soon as it is done. Judging the result is not timed. */
async function step<T>(name: string, work: () => Promise<T>, judge: (result: T) => string | Promise<string>,
    limit?: number): Promise<T> {
    say(`${name}...`)
    const from = process.hrtime.bigint()
    const result = await work()
    const seconds = Number(process.hrtime.bigint() - from) / 1e9
    const over = limit !== undefined && seconds > limit ? `; OVER the limit of ${limit} s` : ''
    const memory = peakMemory()
    row(name, seconds.toFixed(2), memory, `${await judge(result)}${over}`)
    return result
}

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
async function compareBetween(name: string, folder: string, seed: number, expected: Expected, left: string):
    Promise<void> {
    say(`${name}...`)
    const difference = await differences(folder, seed, expected) ?? await gone(path.join(folder, left))
    row(name, '-', peakMemory(), verdict(name, difference))
}

async function measure(root: string, {count, seed}: Options): Promise<void> {
    const folder = path.join(root, 'Samples')
    const restored = path.join(root, 'restored')
    const expected: Expected = invent(seed, count)
    const inBigFolder = [...expected.keys()].filter(name => name.startsWith(`${BIG_FOLDER}/`))
    const deps: LibraryDeps = {
        runner: createCommandRunner(), now: () => new Date(), settleMs: DEFAULT_SETTLE_MS, onStep: () => undefined,
    }

    const duplicates = expected.size - new Set(expected.values()).size
    process.stdout.write(`\n${count} files of ${FILE_SIZE} bytes, ${duplicates} of them with the content of another, `
        + `${inBigFolder.length} in the folder that is moved. Seed ${seed}. Node ${process.versions.node}, `
        + `${process.platform}. Load average at the start: ${os.loadavg().map(load => load.toFixed(2)).join(', ')}.\n\n`)
    row('step', 'seconds', 'peak memory so far (MiB)', 'result')
    row('---', '---:', '---:', '---')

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
    await step('check', () => library.check(), report => {
        const {ok, edited: changed, absent} = report
        return `ok ${ok}, ${verdict('check', unequal([ok, changed.length, absent.length], [true, 0, 0]))}`
    })
    await step('compare the folder', () => differences(folder, seed, expected),
        difference => verdict('the folder', difference))
    await step('compare the restored folder', () => differences(restored, seed, expected),
        difference => verdict('the restored folder', difference))
}

function report(): void {
    if (failures.length > 0) {
        process.stdout.write(`\nFAILED:\n${failures.map(failure => `- ${failure}\n`).join('')}`)
        process.exitCode = 1
    } else {
        process.stdout.write('\nAll comparisons passed.\n')
    }
}

async function main(): Promise<void> {
    const args = process.argv.slice(2)
    const chosen = options(args)
    const part = role()
    if (part.kind === 'refused') {
        throw new Refusal(`${part.variable} is for the script's own use: unset it`)
    } else if (part.kind === 'run') {
        await measure(part.folder, chosen)
        report()
    } else if (part.kind === 'cleaner') {
        process.exitCode = await cleanUpAfter(part.parent, __filename, args)
    } else {
        await requireSpace(chosen)
        process.exitCode = await runAndCleanUp(chosen.parent, __filename, args)
    }
}

main().catch(error => {
    say(error instanceof Refusal ? error.message : `Failed: ${error instanceof Error ? error.stack : String(error)}`)
    process.exitCode = error instanceof Refusal ? 2 : 1
})
