/** What an import does beside planning and recording: reading the older copy and the store, and storing what that lacks. */
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {FreeBytes, sweepStaging} from "@/manager/file-cloner"
import {planImport, ReadFile} from "@/manager/import-planner"
import {readSource, requireSameSource, requireSource, SourceReading} from "@/manager/import-source"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {withSeen} from "@/manager/plan-input"
import {OperationOf, PlanInput} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {DEFAULT_LIMITS, toBatches, TransferLimits} from "@/manager/sync/audio-transfer"
import {requireRoomToTake, ToTake} from "@/manager/sync/old-audio"
import {loadPeers} from "@/manager/sync/peers"
import type {StillToPlace} from "@/manager/sync/placing"
import {heldByArchives} from "@/manager/sync/sharing"
import {Comparison, Content, ContentHash, LibraryPath, Plan, SampleRecord} from "@/manager/types"

export interface ImportDeps {
    readonly layout: Layout
    readonly journal: Pick<Journal, 'contentsBySample'>
    readonly store: BlobStore
    readonly runner: CommandRunner
    readonly sharesBlocks: boolean
    readonly freeBytes: FreeBytes
    /** What the sample folder still needs once these contents are stored. */
    readonly stillToPlace: StillToPlace
    readonly limits?: TransferLimits
}

type ImportOperation = OperationOf<'import'>

/** An older copy as it was read for the plan that is being applied. */
export interface TakenIn {
    /** The records of the samples that the plan adds. */
    readonly added: readonly SampleRecord[]
    readonly reading: SourceReading
}

export interface Importing {
    /** Reads the older copy, and the stored copy of each content that it has. Writes nothing. */
    plan(operation: ImportOperation, input: PlanInput): Promise<Plan>
    /**
     * Reads the older copy again and stores what this machine lacks of it. STALE_PLAN if it is not as it was planned, NO_SPACE
     * if there is no room, and NEEDS_CONFIRMATION if a choice has still to be made, each before anything is stored.
     */
    takeIn(operation: ImportOperation, plan: Plan): Promise<TakenIn>
    /**
     * How the older copy stands now. Only files that have not changed since the reading are not read once more; all stored copies are.
     * Null if the older copy is not there any more.
     */
    compareAgain(operation: ImportOperation, input: PlanInput, reading: SourceReading): Promise<Comparison | null>
}

/** What says that the older copy is gone, and nothing about this machine. */
const GONE: readonly string[] = ['FOLDER_UNAVAILABLE', 'UNREADABLE_FILE', 'BAD_CHOICE']

/** The folders for which a choice has still to be made, '.' being all of the older copy. */
export function openFolders({elsewhere}: Comparison): readonly LibraryPath[] {
    return [...new Set(elsewhere.filter(({choice}) => choice === null).map(({folder}) => folder === '' ? '.' : folder))]
}

export function requireDecided(comparison: Comparison): void {
    const open = openFolders(comparison)
    if (open.length > 0) {
        throw new ManagerError('NEEDS_CONFIRMATION', 'The library has the audio of files in these folders elsewhere, or had it once. '
            + `Choose for each whether they were moved, are copies, or are to be left: ${open.map(name => JSON.stringify(name)).join(', ')}. `
            + 'Nothing was changed', open)
    }
}

export function createImporting(deps: ImportDeps): Importing {
    const {layout, journal, store, runner, stillToPlace, limits = DEFAULT_LIMITS} = deps

    async function planFrom(operation: ImportOperation, input: PlanInput, reading: SourceReading): Promise<Plan> {
        const {files, folders, unusable} = reading
        const held = new Set(await store.confirm([...new Set(files.map(({content}) => content.hash))]))
        // As for `status`, but on an archive itself only what was read just now counts, and not what has the right name.
        const archived = await heldByArchives({layout, store: {list: async () => held}}, await loadPeers(layout.peers))
        const plan = planImport(operation, {...input, files, folders, unusable, held, archived, versions: await journal.contentsBySample()})
        return withSeen(plan, new Map(files.map(({source, seen}) => [source, seen])))
    }

    /** One file for each content that has to be stored: what the plan found lacking, what is gone since, and unsound audio of new samples. */
    async function toStore({ingests, comparison}: Plan, bySource: ReadonlyMap<string, ReadFile>): Promise<readonly ToTake[]> {
        const wanted = new Set(comparison?.notHeld)
        const lacking = new Map<ContentHash, ToTake>()
        const others = new Map<ContentHash, ToTake>()
        for (const {source, path: name, content} of bySource.values()) {
            const isLacking = wanted.has(name) || !await store.holds(content)
            const list = isLacking ? lacking : others
            list.set(content.hash, {...content, source})
        }
        const added = new Set(ingests.flatMap(({source}) => bySource.get(source)?.content.hash ?? []))
        const doubtful = [...others.values()].filter(({hash}) => added.has(hash) && !lacking.has(hash))
        const sound = new Set(await store.confirm(doubtful.map(({hash}) => hash)))
        return [...lacking.values(), ...doubtful.filter(({hash}) => !sound.has(hash))]
    }

    async function takeIn(operation: ImportOperation, plan: Plan): Promise<TakenIn> {
        const {comparison, ingests, deltas} = plan
        if (comparison === null) {
            throw new ManagerError('STALE_PLAN', 'The plan of an import must tell how the older copy stands; plan again')
        }
        requireDecided(comparison)
        const reading = await readSource(await requireSource(operation.source, layout))
        requireSameSource(plan, reading)
        const bySource = new Map(reading.files.map(file => [file.source, file]))
        const contentOf = ({source}: Plan['ingests'][number]): Content => {
            const file = bySource.get(source)
            if (!file) {
                throw new ManagerError('STALE_PLAN', `The plan takes in ${JSON.stringify(path.basename(source))}, which is not in the older copy; `
                    + 'plan again', [source])
            }
            return file.content
        }
        const added = ingests.map((ingest): SampleRecord => ({...ingest.record, content: contentOf(ingest)}))
        const lacking = await toStore(plan, bySource)
        // What an interrupted import has left there takes space too.
        await sweepStaging(runner, layout.staging)
        if (lacking.length + added.length > 0) {
            // The folder is only written to if a change is recorded.
            const placed: StillToPlace = async coming => ingests.length + deltas.length === 0 ? []
                : [...await stillToPlace(coming), ...added.map(({content}) => content)]
            await requireRoomToTake(lacking, deps, placed, limits)
        }
        for (const batch of toBatches(lacking, limits)) {
            const stored = new Set(await store.ingestIfRight(batch))
            const wrong = batch.filter(({hash}) => !stored.has(hash)).map(({source}) => path.basename(source))
            if (wrong.length > 0) {
                throw new ManagerError('STALE_PLAN', 'These files of the older copy changed while they were taken in; plan again: '
                    + wrong.map(name => JSON.stringify(name)).join(', '), wrong)
            }
        }
        return {added, reading}
    }

    async function compareAgain(operation: ImportOperation, input: PlanInput, reading: SourceReading): Promise<Comparison | null> {
        try {
            const now = await readSource(await requireSource(operation.source, layout), reading)
            return (await planFrom(operation, input, now)).comparison
        } catch (e) {
            if (e instanceof ManagerError && GONE.includes(e.code)) {
                return null
            }
            throw e
        }
    }

    return {
        takeIn, compareAgain,
        plan: async (operation, input) => planFrom(operation, input, await readSource(await requireSource(operation.source, layout))),
    }
}
