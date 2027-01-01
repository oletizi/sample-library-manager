/** `import`: compares an older copy of the samples with the library, and takes in what that lacks. */
import path from "node:path"
import {Arguments, UsageError} from "@/cli/args"
import {Context, done, Outcome} from "@/cli/context"
import {effectLines} from "@/cli/holding-commands"
import {comparisonLines, importedLines, Later, laterLines, progressLine, standingLines} from "@/cli/import-lines"
import {count, planLines, toFetchLines} from "@/cli/output"
import {ManagerError} from "@/manager/errors"
import {requireDecided} from "@/manager/importing"
import {LibraryStatus} from "@/manager/library-status"
import {SampleLibrary} from "@/manager/sample-library"
import {FolderChoice, ImportChoice, LibraryPath, OnImportProgress, Operation, Plan, SampleRecord} from "@/manager/types"

const SLOW = 'Reading the whole older copy, and the stored audio of what it has; this can take a long time for a large one.'

/** How often to tell how far the reading is, on a terminal and elsewhere. */
const [EVERY_MS, SELDOM_MS] = [5_000, 60_000]

/** Tells on stderr, now and then, how many files have been read. Nothing with --json, as for a sync. */
function showProgress({io, json, deps}: Context): OnImportProgress {
    const pause = io.isErrTerminal ? EVERY_MS : SELDOM_MS
    let last = deps.now().getTime()
    return step => {
        if (json || step.kind !== 'read') {
            return
        }
        const now = deps.now().getTime()
        if (now - last >= pause) {
            last = now
            io.err(progressLine(step))
        }
    }
}

const CHOICES: readonly ImportChoice[] = ['moved', 'copies', 'leave']

/** The folder in the older copy that a word names; '.' is all of it. */
function folderNamed(word: string, choice: ImportChoice): LibraryPath {
    if (word === '') {
        throw new UsageError(`--${choice} needs the name of a folder in the older copy, or . for all of it`)
    }
    const folder = path.posix.normalize(word).replace(/\/+$/, '')
    return folder === '.' ? '' : folder
}

const choicesOf = (args: Arguments): readonly FolderChoice[] =>
    CHOICES.flatMap(choice => args[choice].map(word => ({folder: folderNamed(word, choice), choice})))

async function planImport(library: SampleLibrary, operation: Operation, onProgress: OnImportProgress): Promise<Plan> {
    try {
        return await library.plan(operation, onProgress)
    } catch (e) {
        throw e instanceof ManagerError && e.code === 'BAD_CHOICE' ? new UsageError(e.message) : e
    }
}

/** What the next update of the folder does beside this, if the import records nothing and so leaves the folder alone. */
function laterOf({sources, deltas, ingests}: Plan, samples: readonly SampleRecord[], {sharing, scan}: LibraryStatus): Later {
    const here = new Set(sources.map(({content}) => content.hash))
    const isMissing = new Set(sharing.missing)
    const placed = deltas.length + ingests.length > 0 ? []
        : samples.filter(({path: name, content}) => isMissing.has(name) && here.has(content.hash)).map(sample => sample.path)
    return {placed, broughtBack: placed.length === 0 ? [] : scan.missing}
}

/** Of those that were to be placed later, the ones whose audio is here now, and that still wait for their files. */
async function stillLater(library: SampleLibrary, {placed: before}: Later): Promise<Later> {
    if (before.length === 0) {
        return {placed: [], broughtBack: []}
    }
    const {waiting, sharing, scan} = await library.status()
    const placed = before.filter(name => waiting.includes(name) && !sharing.missing.includes(name))
    return {placed, broughtBack: placed.length === 0 ? [] : scan.missing}
}

export async function importFolder(context: Context, library: SampleLibrary): Promise<Outcome> {
    const {args, io, json, say} = context
    const [word] = args.positionals
    if (word === '') {
        throw new UsageError('import needs the name of a folder')
    }
    const folder = path.resolve(io.cwd, word)
    const choices = choicesOf(args)
    io.err(SLOW)
    const plan = await planImport(library, {kind: 'import', source: folder, choices}, showProgress(context))
    const {comparison} = plan
    if (comparison === null) {
        throw new Error('The plan of an import has no comparison')
    }
    const samples = await library.list()
    const later = laterOf(plan, samples, await library.status())
    const preview = [...comparisonLines({...plan, comparison}, choices, folder), ...laterLines(later, false), ...standingLines(comparison, folder),
        ...await effectLines(library, plan), ...toFetchLines(plan)]
    const affected = plan.deltas.length + plan.ingests.length
    if (args.dryRun) {
        return done({...plan, later}, [...preview, `Dry run: nothing was changed. Samples that would be affected: ${affected}`])
    }
    preview.forEach(say)
    requireDecided(comparison)
    if (plan.needsConfirmation && !args.yes) {
        const affects = `This affects ${count(affected)}.`
        const lines = planLines(plan, new Set(samples.map(({id}) => id)), library.folder)
        if (json || !io.confirm) {
            throw new ManagerError('NEEDS_CONFIRMATION', `${affects} Nothing was changed. Run it again with --yes to go ahead`, lines)
        }
        if (!await io.confirm(`${affects} Continue?`)) {
            throw new ManagerError('NEEDS_CONFIRMATION', 'Nothing was changed', lines)
        }
    }
    const result = await library.apply(plan, showProgress(context))
    const {skipped, kept, missing, toFetch, comparison: after} = result
    const laterNow = await stillLater(library, later)
    const isWhole = skipped.length + kept.length + missing.length + toFetch.length === 0 && after?.allHeld === true
    const stored = after === null ? comparison.notHeld.length : comparison.notHeld.length - after.notHeld.length
    return done({...result, later: laterNow}, ['', ...importedLines(result, plan, stored, laterNow, folder)], isWhole ? 0 : 4)
}
