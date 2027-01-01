/** What an import does beside planning and recording: reading the older copy and the store, and storing what that lacks. */
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {FreeBytes, sweepStaging} from "@/manager/file-cloner"
import {planImport, ReadFile} from "@/manager/import-planner"
import {alteredAmong, changedSince, readSource, requireSameSource, requireSource, SourceReading} from "@/manager/import-source"
import {Part} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import type {ApplyResult} from "@/manager/pending-changes"
import {SeenPlan, withSeen} from "@/manager/plan-input"
import {OperationOf, PlanInput} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {DEFAULT_LIMITS, toBatches, TransferLimits} from "@/manager/sync/audio-transfer"
import {metadataOf} from "@/manager/skipped-files"
import {requireRoomToTake, ToTake} from "@/manager/sync/old-audio"
import {loadPeers} from "@/manager/sync/peers"
import type {StillToPlace} from "@/manager/sync/placing"
import {heldByOtherArchives} from "@/manager/sync/sharing"
import {Comparison, Content, ContentHash, LibraryPath, OnImportProgress, Plan, SampleRecord} from "@/manager/types"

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

/** How the older copy stands after an import, or why that is not known. */
export type Closing = Pick<ApplyResult, 'comparison' | 'notCompared'>

export interface Importing {
    /** Reads the older copy, and the stored copy of each content that it has. Writes nothing. */
    plan(operation: ImportOperation, input: PlanInput, onProgress?: OnImportProgress): Promise<SeenPlan>
    /**
     * Reads the older copy again and stores what this machine lacks of it. STALE_PLAN if it is not as it was planned, NO_SPACE
     * if there is no room, and NEEDS_CONFIRMATION if a choice has still to be made, each before anything is stored. `part` tells
     * which of the new samples come into the folder.
     */
    takeIn(operation: ImportOperation, plan: Plan, part: Part, onProgress?: OnImportProgress): Promise<TakenIn>
    /**
     * How the older copy stands now. Only files that have not changed since the reading are not read once more; all stored copies are.
     * Never fails: the import is done by then, so whatever goes wrong is only the reason why there is no comparison.
     */
    compareAgain(operation: ImportOperation, lookAtLibrary: () => Promise<PlanInput>, reading: SourceReading,
                 onProgress?: OnImportProgress): Promise<Closing>
}

const QUIET: OnImportProgress = () => undefined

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

function requireUnaltered(altered: readonly string[]): void {
    if (altered.length > 0) {
        throw new ManagerError('STALE_PLAN', 'These files of the older copy changed or went away while they were taken in; plan again: '
            + altered.map(name => JSON.stringify(name)).join(', '), altered)
    }
}

export function createImporting(deps: ImportDeps): Importing {
    const {layout, journal, store, runner, stillToPlace, limits = DEFAULT_LIMITS} = deps

    /** Says how many of the stored copies have been read. */
    async function confirm(hashes: readonly ContentHash[], onProgress: OnImportProgress): Promise<ReadonlySet<ContentHash>> {
        let files = 0
        return new Set(await store.confirm(hashes, () => onProgress({kind: 'read', what: 'stored audio', files: ++files, ofFiles: hashes.length})))
    }

    async function planFrom(folder: string, operation: ImportOperation, input: PlanInput, reading: SourceReading,
                            onProgress: OnImportProgress): Promise<SeenPlan> {
        const {files, folders, unusable, skipped} = reading
        const held = await confirm([...new Set(files.map(({content}) => content.hash))], onProgress)
        const {archive: isArchive} = await loadMachine(layout.machine)
        const {held: inOtherArchives, troubles: archivedLists} = await heldByOtherArchives(layout, await loadPeers(layout.peers))
        const versions = await journal.contentsBySample()
        // Last of all, as reading can take hours in which the older copy changes.
        const changed = await changedSince(folder, reading, onProgress)
        const plan = planImport(operation, {
            ...input, files, folders, unusable, metadata: metadataOf(skipped), changed, held, isArchive, inOtherArchives, archivedLists, versions,
        })
        return withSeen(plan, new Map(files.map(({source, seen}) => [source, seen])))
    }

    /** One file for each content that has to be stored: what the plan found lacking, what is gone since, and unsound audio of new samples. */
    async function toStore({ingests, comparison}: Plan, bySource: ReadonlyMap<string, ReadFile>, onProgress: OnImportProgress): Promise<readonly ToTake[]> {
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
        const sound = await confirm(doubtful.map(({hash}) => hash), onProgress)
        return [...lacking.values(), ...doubtful.filter(({hash}) => !sound.has(hash))]
    }

    async function takeIn(operation: ImportOperation, plan: Plan, part: Part, onProgress: OnImportProgress = QUIET): Promise<TakenIn> {
        const {comparison, ingests, deltas} = plan
        if (comparison === null) {
            throw new ManagerError('STALE_PLAN', 'The plan of an import must tell how the older copy stands; plan again')
        }
        requireDecided(comparison)
        const folder = await requireSource(operation.source, layout)
        const reading = await readSource(folder, onProgress)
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
        const lacking = await toStore(plan, bySource, onProgress)
        // What an interrupted import has left there takes space too.
        await sweepStaging(runner, layout.staging)
        if (lacking.length + added.length > 0) {
            // The folder is only written to if a change is recorded.
            const placed: StillToPlace = async coming => ingests.length + deltas.length === 0 ? []
                : [...await stillToPlace(coming), ...added.filter(({path: name}) => part.holds(name)).map(({content}) => content)]
            await requireRoomToTake(lacking, deps, placed, limits)
        }
        for (const batch of toBatches(lacking, limits)) {
            const nameOf = ({source}: ToTake): string => path.relative(folder, source)
            try {
                const stored = new Set(await store.ingestIfRight(batch))
                requireUnaltered(batch.filter(({hash}) => !stored.has(hash)).map(nameOf))
            } catch (e) {
                // Copying fails if a file is gone. If none is altered, it is no fault of the older copy.
                requireUnaltered(await alteredAmong(folder, batch.map(nameOf), reading))
                throw e
            }
        }
        return {added, reading}
    }

    async function plan(operation: ImportOperation, input: PlanInput, onProgress: OnImportProgress = QUIET, earlier?: SourceReading): Promise<SeenPlan> {
        const folder = await requireSource(operation.source, layout)
        return planFrom(folder, operation, input, await readSource(folder, onProgress, earlier), onProgress)
    }

    async function compareAgain(operation: ImportOperation, lookAtLibrary: () => Promise<PlanInput>, reading: SourceReading,
                                onProgress?: OnImportProgress): Promise<Closing> {
        try {
            return {comparison: (await plan(operation, await lookAtLibrary(), onProgress, reading)).comparison, notCompared: null}
        } catch (e) {
            return {comparison: null, notCompared: e instanceof Error ? e.message : String(e)}
        }
    }

    return {takeIn, compareAgain, plan: (operation, input, onProgress) => plan(operation, input, onProgress)}
}
