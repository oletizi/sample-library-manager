/** The commands of `sample-library`. What they do to a library is all the manager's doing. */
import {lstat, readFile} from "node:fs/promises"
import {hostname} from "node:os"
import path from "node:path"
import {
    Arguments, helpText, libraryPath, matchChange, parseArguments, parseDay, parseLimit, quoted,
    requireChangeForm, statsIfAllowed, typedFrom, UsageError, wantsJson,
} from "@/cli/args"
import {Surroundings} from "@/cli/conflict-choices"
import {conflictLines} from "@/cli/conflict-lines"
import {
    changeLines, checkLines, count, leftOutLines, paths, planLines, previewLines, resultLines, showLines, statusLines, toJson,
} from "@/cli/output"
import {plain} from "@/cli/plain"
import {uncertainWarning} from "@/cli/uncertain-lines"
import {ErrorCode, ManagerError} from "@/manager/errors"
import {configFile, findFolder, layoutFor, loadConfig, saveConfig, statsIfAny} from "@/manager/layout"
import {isUnder, pathKey} from "@/manager/paths"
import {conflictCount} from "@/manager/planner"
import {createCommandRunner} from "@/manager/process"
import {DEFAULT_SETTLE_MS, initLibrary, LibraryDeps, openLibrary, SampleLibrary} from "@/manager/sample-library"
import {ChangeId, Conflict, LibraryPath, Operation, Plan, SampleId} from "@/manager/types"

export interface CliIo {
    readonly out: (line: string) => void
    readonly err: (line: string) => void
    /** Null when there is nobody to ask. */
    readonly confirm: ((question: string) => Promise<boolean>) | null
    readonly env: NodeJS.ProcessEnv
    readonly cwd: string
}

/** What a command ends with: `lines` for people, `value` for --json. */
interface Outcome {
    readonly code: number
    readonly value: unknown
    readonly lines: readonly string[]
}

interface Context {
    readonly args: Arguments
    readonly io: CliIo
    readonly deps: LibraryDeps
    readonly json: boolean
    /** Prints before the command has ended; nothing with --json. */
    readonly say: (line: string) => void
}

function done(value: unknown, lines: readonly string[], code = 0): Outcome {
    return {code, value, lines}
}

const SLOW = 'Reading the whole library; this can take a long time for a large one.'

function defaultDeps(): LibraryDeps {
    return {runner: createCommandRunner(), now: () => new Date(), settleMs: DEFAULT_SETTLE_MS, onStep: () => undefined}
}

function configPath({env, cwd}: CliIo): string {
    return path.resolve(cwd, configFile(env))
}

async function openConfigured({io, deps}: Context): Promise<SampleLibrary> {
    const file = configPath(io)
    const config = await loadConfig(file)
    if (!config) {
        throw new ManagerError('NO_LIBRARY',
            `No library is set up (there is no ${file}). Start one with: sample-library init <folder>`)
    }
    return openLibrary(config.folder, deps)
}

async function isSameFolder(one: string, other: string): Promise<boolean> {
    const [a, b] = [await statsIfAllowed(one), await statsIfAllowed(other)]
    return one === other || (a !== null && b !== null && a.dev === b.dev && a.ino === b.ino)
}

/** Opens a library that is there already and, unless the config names it, writes that. Changes nothing else. */
async function connect({io, deps}: Context, folder: string, isConfigured: boolean): Promise<Outcome> {
    const file = configPath(io)
    const library = await openLibrary(folder, deps)
    // Read before the config is written, so that it never names a library that cannot be read.
    const samples = (await library.list()).length
    if (!isConfigured) {
        await saveConfig(file, {version: 1, folder: library.folder})
    }
    const told = isConfigured ? `${library.folder} is the library already, as ${file} says. It has`
        : `Found an existing library and connected to it: ${library.folder}, with`
    return done({folder: library.folder, config: file, samples, existing: true}, [`${told} ${count(samples)}.`])
}

async function init(context: Context): Promise<Outcome> {
    const {args, io, deps} = context
    const file = configPath(io)
    const folder = path.resolve(io.cwd, args.positionals[0])
    const current = await loadConfig(file)
    if (current && await statsIfAny(lstat, layoutFor(current.folder).data)) {
        if (await isSameFolder(current.folder, folder)) {
            return connect(context, current.folder, true)
        }
        throw new ManagerError('ALREADY_EXISTS', `${current.folder} is the library already, as ${file} says. To make `
            + 'another one, set SAMPLE_LIBRARY_CONFIG to a different config file', [current.folder])
    }
    const layout = await findFolder(folder)
    if (await statsIfAny(lstat, layout.data)) {
        return connect(context, layout.folder, false)
    }
    const options = {machineName: args.name ?? hostname(), acceptDoubleSpace: args.acceptDoubleSpace}
    io.err(SLOW)
    let library: SampleLibrary
    try {
        library = await initLibrary(folder, options, deps)
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'NO_BLOCK_SHARING') {
            throw new ManagerError(e.code, `${e.message}: every sample would be stored twice, once in ${folder} and `
                + 'once in the library data beside it. To go on anyway, add --accept-double-space', e.details)
        }
        throw e
    }
    // Last, so that the config never names a library that was not made.
    await saveConfig(file, {version: 1, folder: library.folder})
    const {samples, scan: {unsupported: leftOut}} = await library.status()
    return done({folder: library.folder, config: file, samples, existing: false, leftOut},
        [`The library is ready: ${library.folder}`, `Samples: ${samples}`, ...leftOutLines(leftOut)])
}

/** What a plan would do, in words. */
interface Effect {
    readonly lines: readonly string[]
    readonly preview: readonly string[]
    /** What is said before the question, warnings included. */
    readonly affects: string
    readonly warnings: readonly string[]
    readonly total: string
}

/** What a plan would do, and what to ask before it does. A resolve is final, so all that it settles is listed. */
function effectOf(plan: Plan, known: ReadonlySet<SampleId>, folder: string): Effect {
    if (plan.operation.kind === 'resolve') {
        const lines = conflictLines(plan.settles)
        return {
            lines, preview: lines.map(line => `  ${line}`), warnings: [], total: `Conflicts that would be settled: ${lines.length}`,
            affects: `This settles ${conflictCount(lines.length)} as shown, which cannot be undone.`,
        }
    }
    const lines = planLines(plan, known, folder)
    const warnings = plan.uncertain.length === 0 ? [] : [uncertainWarning(plan.uncertain)]
    return {
        lines, preview: previewLines(lines, []), warnings, total: `Samples that would be affected: ${lines.length}`,
        affects: [`This affects ${count(lines.length)}.`, ...warnings].join(' '),
    }
}

/** Plans, shows the effect, asks if it is a large one, and applies. */
async function change(context: Context, library: SampleLibrary, operation: Operation): Promise<Outcome> {
    const {args, io, json, say} = context
    const plan = await library.plan(operation)
    const known = new Set((await library.list()).map(record => record.id))
    const {lines, preview, affects, warnings, total} = effectOf(plan, known, library.folder)
    const leftOut = previewLines([], plan.skipped)
    const asks = plan.needsConfirmation && !args.yes
    if (args.dryRun) {
        return done(plan, [...preview, ...leftOut, ...warnings, `Dry run: nothing was changed. ${total}`])
    }
    [...preview, ...asks ? leftOut : []].forEach(say)
    if (asks) {
        if (json || !io.confirm) {
            throw new ManagerError('NEEDS_CONFIRMATION', `${affects} Nothing was changed. `
                + 'Run it again with --yes to go ahead', lines)
        }
        if (!await io.confirm(`${affects} Continue?`)) {
            throw new ManagerError('NEEDS_CONFIRMATION', 'Nothing was changed', lines)
        }
    }
    const result = await library.apply(plan)
    const isPartial = result.skipped.length + result.kept.length + result.missing.length > 0
    // With --json nothing was listed before, so the result tells what cannot be undone.
    const value = plan.settles.length === 0 ? result : {...result, settles: plan.settles}
    return done(value, resultLines(result, plan.settles.length), isPartial ? 4 : 0)
}

/** `mv` takes the whole new path; a folder as the target is taken for a slip. */
async function requireNewPath({args}: Context, library: SampleLibrary, from: LibraryPath, to: LibraryPath):
    Promise<void> {
    const [typedFrom, typedTo] = args.positionals
    // A slash at the end asks for the sample to go into a folder of that name, even one that is not there yet.
    const isIntoNew = typedTo.endsWith('/')
        && (await library.list(from)).some(record => pathKey(record.path) === pathKey(from))
    // Only the letter case changes, or a folder would go into itself, which the plan refuses.
    if (!isIntoNew && to !== '' && isUnder(to, from)) {
        return
    }
    const isFolder = isIntoNew || to === '' || (await statsIfAllowed(path.join(library.folder, to)))?.isDirectory()
        || (await library.list(to)).some(record => isUnder(record.path, to) && pathKey(record.path) !== pathKey(to))
    if (isFolder) {
        // The name of a sample with a slash after it can only mean that name.
        const meant = pathKey(from) === pathKey(to) ? typedTo.replace(/\/+$/, '') : path.join(typedTo, path.basename(from))
        const target = pathKey(from) === pathKey(to) ? to : path.posix.join(to, path.basename(from))
        if (target === from) {
            throw new ManagerError('NOTHING_TO_DO', `${JSON.stringify(from)} is there already`, [from])
        }
        const marker = typedFrom.startsWith('-') || meant.startsWith('-') ? ['--'] : []
        throw new ManagerError('PATH_TAKEN', `${JSON.stringify(typedTo)} names a folder, and mv takes the whole new path. `
            + `Did you mean: ${['sample-library mv', ...marker, quoted(typedFrom), quoted(meant)].join(' ')}`, [to])
    }
}

async function fullId(library: SampleLibrary, start: string): Promise<ChangeId> {
    requireChangeForm(start)
    return matchChange(start, await library.log())
}

/** A path that has to name something inside the library, not the whole of it. */
async function inside({io}: Context, library: SampleLibrary, word: string): Promise<LibraryPath> {
    const found = await libraryPath(word, library.folder, io.cwd)
    if (found === '') {
        throw new UsageError(`${JSON.stringify(word)} is the library folder itself; name something inside it`)
    }
    return found
}

/** Undefined when no path was given, or the whole library was named. */
async function part({io}: Context, library: SampleLibrary, word: string | undefined):
    Promise<LibraryPath | undefined> {
    return word === undefined ? undefined : await libraryPath(word, library.folder, io.cwd) || undefined
}

async function operationFor(context: Context, library: SampleLibrary, name: string): Promise<Operation | null> {
    const {args: {positionals, into}, io} = context
    const [first, second] = positionals
    switch (name) {
        case 'add':
            return {
                kind: 'add', sources: positionals.map(source => path.resolve(io.cwd, source)),
                into: await part(context, library, into) ?? '',
            }
        case 'mv': {
            const from = await inside(context, library, first)
            const to = await libraryPath(second, library.folder, io.cwd)
            await requireNewPath(context, library, from, to)
            return {kind: 'move', from, to}
        }
        case 'rm':
            return {kind: 'delete', path: await inside(context, library, first)}
        case 'record': {
            const named: LibraryPath[] = []
            for (const word of positionals) {
                named.push(await libraryPath(word, library.folder, io.cwd))
            }
            return {kind: 'record', paths: named.length === 0 || named.includes('') ? undefined : named}
        }
        case 'resolve':
            return {kind: 'resolve', path: await libraryPath(first, library.folder, io.cwd)}
        case 'undo':
        case 'redo':
            return {kind: name, change: await fullId(library, first), path: await part(context, library, second)}
        default:
            return null
    }
}

async function log(context: Context, library: SampleLibrary): Promise<Outcome> {
    const {args: {since, until, limit, machine, positionals}} = context
    // Before the library is read, so that a mistake is told at once.
    const filter = {
        since: since === undefined ? undefined : parseDay('since', since),
        until: until === undefined ? undefined : parseDay('until', until),
        limit: limit === undefined ? undefined : parseLimit(limit), machine,
    }
    const changes = await library.log({...filter, path: await part(context, library, positionals[0])})
    if (changes.length === 0 && !context.json) {
        context.io.err('No changes match.')
    }
    return done(changes, changes.flatMap(changeLines))
}

const NOTHING_AROUND: Omit<Surroundings, 'scan'> = {samples: [], folders: new Set()}

/** What decides what can be typed about conflicts, which is all that it is for. */
async function surroundings(library: SampleLibrary, conflicts: readonly Conflict[]): Promise<Omit<Surroundings, 'scan'>> {
    if (conflicts.length === 0) {
        return NOTHING_AROUND
    }
    const folders = new Set<LibraryPath>()
    for (const place of conflicts.flatMap(conflict => conflict.kind === 'moved-twice' ? conflict.others : [])) {
        if ((await statsIfAllowed(path.join(library.folder, place)))?.isDirectory()) {
            folders.add(place)
        }
    }
    return {samples: await library.list(), folders}
}

/** Shows who this machine is, after setting its role if one was asked for. */
async function machine({args}: Context, library: SampleLibrary): Promise<Outcome> {
    if (args.archive !== undefined) {
        await library.setArchive(args.archive)
    }
    const shown = await library.machine()
    return done(shown, [`Name: ${shown.name}`, `ID: ${shown.id}`, `Role: ${shown.archive ? 'archive' : 'ordinary'}`])
}

async function read(context: Context, library: SampleLibrary, name: string): Promise<Outcome> {
    const {args, io} = context
    const [first] = args.positionals
    switch (name) {
        case 'status': {
            const status = await library.status()
            const around = context.json ? NOTHING_AROUND : await surroundings(library, status.conflicts)
            return done(status, statusLines(library.folder, status, around, await typedFrom(library.folder, io.cwd)))
        }
        case 'ls': {
            const wanted = await part(context, library, first)
            const samples = await library.list(wanted)
            if (wanted !== undefined && samples.length === 0) {
                throw new ManagerError('NOT_FOUND', `No sample at ${JSON.stringify(wanted)}`, [wanted])
            }
            return done(samples, paths(samples))
        }
        case 'find': {
            const samples = await library.find(first)
            return done(samples, paths(samples))
        }
        case 'log':
            return log(context, library)
        case 'machine':
            return machine(context, library)
        case 'show': {
            const shown = await library.show(await fullId(library, first))
            return done(shown, showLines(shown.change, shown.deltas))
        }
        case 'restore': {
            if (args.at === undefined || args.to === undefined) {
                throw new UsageError('restore needs both --at <change> and --to <folder>')
            }
            const to = path.resolve(io.cwd, args.to)
            const {written} = await library.restore(await fullId(library, args.at), to)
            return done({written, to}, [`Wrote ${count(written)} to ${to}`])
        }
        case 'check': {
            io.err(SLOW)
            const report = await library.check()
            return done(report, checkLines(report), report.ok ? 0 : 1)
        }
        default:
            throw new UsageError(`Unknown command: ${name}`)
    }
}

async function version(): Promise<string> {
    const file = path.join(__dirname, '../../package.json')
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (typeof value === 'object' && value !== null && 'version' in value && typeof value.version === 'string') {
        return value.version
    }
    throw new Error(`There is no version in ${file}`)
}

async function dispatch(context: Context): Promise<Outcome> {
    const {args} = context
    const {command} = args
    if (args.help) {
        const help = helpText(command)
        return done({help}, help.split('\n'))
    }
    if (args.version) {
        const found = await version()
        return done({version: found}, [found])
    }
    if (!command) {
        throw new UsageError('Name a command')
    }
    if (args.dryRun && (command.name === 'init' || command.name === 'restore')) {
        throw new UsageError(`${command.name} cannot be previewed, so --dry-run is not possible`)
    }
    if (args.dryRun && args.archive !== undefined) {
        throw new UsageError('Setting the role cannot be previewed, so --dry-run is not possible')
    }
    if (command.name === 'init') {
        return init(context)
    }
    const library = await openConfigured(context)
    const operation = await operationFor(context, library, command.name)
    return operation ? change(context, library, operation) : read(context, library, command.name)
}

/** The errors that do not exit with 1. */
const EXITS: Partial<Record<ErrorCode, number>> = {NEEDS_CONFIRMATION: 3, RECORDED_NOT_APPLIED: 4}

/** Prints an error and returns the exit code it stands for. */
function report(error: unknown, {io, json}: {io: CliIo; json: boolean}): number {
    const message = error instanceof Error ? error.message : String(error)
    const [code, details, exit] = error instanceof UsageError ? ['BAD_USAGE', [], 2] as const
        : error instanceof ManagerError ? [error.code, error.details, EXITS[error.code] ?? 1] as const
            : ['UNEXPECTED', [], 1] as const
    if (json) {
        // Absent unless the error names a change.
        io.out(toJson({error: {code, message, details, change: error instanceof ManagerError ? error.change : undefined}}))
    } else {
        io.err(plain(message))
        // What would be affected has been shown already.
        if (code !== 'NEEDS_CONFIRMATION') {
            details.filter(detail => detail !== '' && !message.includes(detail))
                .forEach(detail => io.err(plain(detail)))
        }
        if (code === 'BAD_USAGE') {
            io.err('See: sample-library --help')
        }
    }
    if (code === 'UNEXPECTED' && io.env.DEBUG && error instanceof Error) {
        (error.stack ?? '').split('\n').forEach(line => io.err(plain(line)))
    }
    return exit
}

/** Runs one command line and returns the exit code. Touches no part of the process but what `io` gives. */
export async function runCli(argv: readonly string[], io: CliIo, deps: LibraryDeps = defaultDeps()): Promise<number> {
    const json = wantsJson(argv)
    try {
        const args = parseArguments(argv)
        const say = json ? () => undefined : (line: string) => io.out(plain(line))
        const outcome = await dispatch({args, io, deps, json, say})
        if (json) {
            io.out(toJson(outcome.value))
        } else {
            outcome.lines.forEach(say)
        }
        return outcome.code
    } catch (e) {
        return report(e, {io, json})
    }
}
