/** The commands of `sample-library`. What they do to a library is all the manager's doing. */
import {lstat, readFile} from "node:fs/promises"
import {hostname} from "node:os"
import path from "node:path"
import {
    helpText, libraryPath, matchChange, parseArguments, parseDay, parseLimit, quoted,
    requireChangeForm, statsIfAllowed, typedFrom, UsageError, wantsJson,
} from "@/cli/args"
import {FolderOnDisk, isAtSkipped, lookInto} from "@/cli/at-skipped"
import {Surroundings} from "@/cli/conflict-choices"
import {conflictLines} from "@/cli/conflict-lines"
import {
    changeLines, checkLines, count, leftOutLines, planLines, previewLines, resultLines, showLines, skippedLines, statusLines, toJson,
} from "@/cli/output"
import {CliIo, Context, done, Outcome} from "@/cli/context"
import {errorParts} from "@/cli/error-report"
import {holdingFor, showHolding} from "@/cli/holding-commands"
import {effectText, FETCHED_BY_SYNC, listedLines} from "@/cli/holding-lines"
import {importFolder} from "@/cli/import-command"
import {plain} from "@/cli/plain"
import {askingForSpace, configPath, defaultDeps, endJoin, isSameFolder, setUp, setUpMeanwhile} from "@/cli/setup"
import {connectMachine, disconnectMachine, joinMachine, syncMachines} from "@/cli/sync-commands"
import {uncertainWarning} from "@/cli/uncertain-lines"
import {ManagerError} from "@/manager/errors"
import {isHolding} from "@/manager/holding/planner"
import {findFolder, layoutFor, LibraryConfig, loadConfig, statsIfAny} from "@/manager/layout"
import {isUnder, pathKey} from "@/manager/paths"
import {conflictCount} from "@/manager/planner"
import {initLibrary, LibraryDeps, openLibrary, SampleLibrary} from "@/manager/sample-library"
import {NO_METADATA, requireOwnName} from "@/manager/skipped-files"
import {ChangeId, Conflict, LibraryPath, Operation, Plan, SampleId, SkippedMetadata} from "@/manager/types"

export type {CliIo} from "@/cli/context"

const SLOW = 'Reading the whole library; this can take a long time for a large one.'

async function openConfigured({io, deps}: Context): Promise<SampleLibrary> {
    const file = configPath(io)
    const config = await loadConfig(file)
    if (!config) {
        throw new ManagerError('NO_LIBRARY',
            `No library is set up (there is no ${file}). Start one with: sample-library init <folder>, or become a `
            + 'member of one that another machine has with: sample-library join <address> --to <new folder>')
    }
    const library = await openLibrary(config.folder, deps)
    await endJoin(file, layoutFor(library.folder))
    return library
}

/** Opens a library that is there already and, unless the config names it, writes that. Changes nothing else. */
async function useExisting({io, deps}: Context, folder: string, before: LibraryConfig | null, isConfigured: boolean): Promise<Outcome> {
    const file = configPath(io)
    const library = await openLibrary(folder, deps)
    // Read before the config is written, so that it never names a library that cannot be read.
    const samples = (await library.list()).length
    const other = isConfigured ? null : await setUp(file, library.folder, before)
    if (other !== null) {
        throw setUpMeanwhile(file, library.folder, other)
    }
    await endJoin(file, layoutFor(library.folder))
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
            return useExisting(context, current.folder, current, true)
        }
        throw new ManagerError('ALREADY_EXISTS', `${current.folder} is the library already, as ${file} says. To make `
            + 'another one, set SAMPLE_LIBRARY_CONFIG to a different config file', [current.folder])
    }
    const layout = await findFolder(folder)
    if (await statsIfAny(lstat, layout.data)) {
        return useExisting(context, layout.folder, current, false)
    }
    let metadata = NO_METADATA
    const options = {
        machineName: args.name ?? hostname(), acceptDoubleSpace: args.acceptDoubleSpace,
        onSkipped: (skipped: SkippedMetadata): void => {
            metadata = skipped
        },
    }
    io.err(SLOW)
    const library = await askingForSpace(folder, () => initLibrary(folder, options, deps))
    // Last, so that the config never names a library that was not made.
    const other = await setUp(file, library.folder, current)
    if (other !== null) {
        throw setUpMeanwhile(file, library.folder, other)
    }
    const {samples, scan: {unsupported: leftOut}} = await library.status()
    return done({folder: library.folder, config: file, samples, existing: false, leftOut, ...metadata},
        [`The library is ready: ${library.folder}`, `Samples: ${samples}`, ...skippedLines(metadata), ...leftOutLines(leftOut)])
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
    if (isHolding(plan.operation)) {
        const lines = [plan.meta.summary, effectText(plan)]
        return {lines, preview: lines.map(line => `  ${line}`), warnings: [], total: '', affects: `${lines.join('. ')}.`}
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
    // On a machine that holds everything the lines above say as much.
    const effect = isHolding(operation) || (await library.holding()).length === 0 ? [] : [`  ${effectText(plan)}`]
    const leftOut = previewLines([], plan.skipped)
    const asks = plan.needsConfirmation && !args.yes
    if (args.dryRun) {
        return done(plan, [...preview, ...effect, ...leftOut, ...skippedLines(plan), ...warnings, `Dry run: nothing was changed. ${total}`.trimEnd()])
    }
    [...preview, ...effect, ...asks ? leftOut : []].forEach(say)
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
    const isFetched = operation.kind === 'hold' && result.missing.length > 0
    return done(value, [...resultLines(result, plan.settles.length, isHolding(operation) || result.affected > 0), ...skippedLines(result),
        ...isFetched ? [FETCHED_BY_SYNC] : []], isPartial ? 4 : 0)
}

/** `mv` takes the whole new path; a folder as the target is taken for a slip. */
async function requireNewPath({args}: Context, library: SampleLibrary, from: LibraryPath, to: LibraryPath):
    Promise<void> {
    const [typedFrom, typedTo] = args.positionals
    // A slash at the end asks for the sample to go into a folder of that name, even one that is not there yet.
    const isSample = (await library.list(from)).some(record => pathKey(record.path) === pathKey(from))
    const isIntoNew = typedTo.endsWith('/') && isSample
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
        // What it would suggest is refused.
        requireOwnName(target, isSample, from)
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
        case 'hold':
        case 'release':
            return holdingFor(context, library, name)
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

const NOTHING_AROUND: Omit<Surroundings, 'scan'> = {samples: [], folders: new Map(), skipped: new Set()}

/** Where a command about a conflict would put a sample. */
function placesOf(conflict: Conflict): readonly LibraryPath[] {
    return conflict.kind === 'moved-twice' ? conflict.others : conflict.kind === 'edited-twice' ? [conflict.path] : []
}

/** What decides what can be typed about conflicts, which is all that it is for. */
async function surroundings(library: SampleLibrary, conflicts: readonly Conflict[]): Promise<Omit<Surroundings, 'scan'>> {
    if (conflicts.length === 0) {
        return NOTHING_AROUND
    }
    const samples = await library.list()
    const isThere = new Set(samples.map(sample => pathKey(sample.path)))
    const [folders, skipped] = [new Map<LibraryPath, FolderOnDisk>(), new Set<LibraryPath>()]
    for (const place of conflicts.flatMap(placesOf)) {
        if ((await statsIfAllowed(path.join(library.folder, place)))?.isDirectory()) {
            folders.set(place, await lookInto(library.folder, place, name => isThere.has(pathKey(name))))
        }
        if (await isAtSkipped(library.folder, place)) {
            skipped.add(place)
        }
    }
    return {samples, folders, skipped}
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
            return done(samples, listedLines(samples))
        }
        case 'find': {
            const samples = await library.find(first)
            return done(samples, listedLines(samples))
        }
        case 'hold':
            return showHolding(library)
        case 'log':
            return log(context, library)
        case 'machine':
            return machine(context, library)
        case 'sync':
            return syncMachines(context, library)
        case 'connect':
            return connectMachine(context, library)
        case 'disconnect':
            return disconnectMachine(context, library)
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

const NOT_PREVIEWED: readonly string[] = ['init', 'join', 'restore', 'sync', 'connect', 'disconnect']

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
    if (args.dryRun && NOT_PREVIEWED.includes(command.name)) {
        throw new UsageError(`${command.name} cannot be previewed, so --dry-run is not possible`)
    }
    if (args.dryRun && args.archive !== undefined) {
        throw new UsageError('Setting the role cannot be previewed, so --dry-run is not possible')
    }
    if (command.name === 'init') {
        return init(context)
    }
    if (command.name === 'join') {
        return joinMachine(context)
    }
    const library = await openConfigured(context)
    if (command.name === 'import') {
        return importFolder(context, library)
    }
    const operation = await operationFor(context, library, command.name)
    return operation ? change(context, library, operation) : read(context, library, command.name)
}

/** The errors that do not exit with 1. */
const EXITS: ReadonlyMap<string, number> = new Map([['BAD_USAGE', 2], ['NEEDS_CONFIRMATION', 3], ['RECORDED_NOT_APPLIED', 4]])

/** Prints an error and returns the exit code it stands for. */
function report(error: unknown, {io, json}: {io: CliIo; json: boolean}): number {
    const parts = errorParts(error)
    const {code, message, details} = parts
    if (json) {
        io.out(toJson({error: parts}))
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
    return EXITS.get(code) ?? 1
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
