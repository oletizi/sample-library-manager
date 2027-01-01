/** Audio that a change needs: whether this machine or an archive has it, and what is still to be fetched after the change. */
import path from "node:path"
import {BlobStore, hashFile} from "@/manager/blob-store"
import {damagedOf} from "@/manager/damaged-audio"
import {ManagerError} from "@/manager/errors"
import {mapLimited} from "@/manager/files"
import {FolderState} from "@/manager/folder-state"
import {Part} from "@/manager/holding/part"
import {isHolding} from "@/manager/holding/planner"
import {Layout} from "@/manager/layout"
import type {ApplyResult} from "@/manager/pending-changes"
import type {SeenPlan} from "@/manager/plan-input"
import {pathKey} from "@/manager/paths"
import {samples} from "@/manager/planner"
import {makePlan} from "@/manager/projection-planner"
import {checkOnce} from "@/manager/projector"
import {RecordedFiles, recordedFrom} from "@/manager/recorded-files"
import {ArchivesWord, wordOfArchives} from "@/manager/sync/sharing"
import {Content, ContentHash, LibraryPath, SampleDelta, SampleId, SampleRecord} from "@/manager/types"

type Records = ReadonlyMap<SampleId, SampleRecord>

const FILES_AT_ONCE = 8

/** For one plan or one change, so that all of it goes by the same word of the archives. That is read only if something is not here. */
export interface NeededAudio {
    /**
     * Refuses a change that brings back audio which is neither sound here nor on an archive, as far as that said at the last sync. What is here is read for that.
     * Gives what was read. `part` is what belongs on this machine.
     */
    require(records: Records, deltas: readonly SampleDelta[], part: Part): Promise<readonly ContentHash[]>
    /**
     * What `apply` will tell as to be fetched. `here` is what belongs on this machine once the plan is carried out, `state` the folder as
     * it is now, and `gone` the files that the owner has removed from it.
     */
    foresee(plan: SeenPlan, here: Records, state: FolderState, gone: readonly LibraryPath[]): Promise<readonly LibraryPath[]>
    /**
     * Sorts samples whose files wait for their audio by whether an archive has that. `here` is what belongs on this machine now: a path
     * that no sample of it has is told of no more.
     */
    sortOut(waiting: readonly LibraryPath[], here: Records): Promise<Pick<ApplyResult, 'missing' | 'toFetch'>>
}

export interface NeededAudioDeps {
    readonly layout: Layout
    /** The ID of this machine. */
    readonly machine: string
    readonly store: BlobStore
}

/** Whether applying the plan makes no change, so that the folder is left alone too. */
export const recordsNothing = ({operation, deltas, ingests}: SeenPlan): boolean =>
    operation.kind !== 'resolve' && !isHolding(operation) && deltas.length + ingests.length === 0

/**
 * Refuses a change that needs audio of these samples. On most machines the audio of older versions was never there, which is no fault.
 * `isAway` says that some of the missing ones do not belong on this machine, so that no sync fetches their audio.
 */
function requireAudio(missing: readonly LibraryPath[], damaged: readonly LibraryPath[], isAway: boolean, troubles: readonly string[]): void {
    const of = (names: readonly LibraryPath[]): string => `${samples(names.length)}, such as ${JSON.stringify(names[0])}`
    const reasons = [
        ...missing.length === 0 ? [] : [`This needs audio that is not on this machine, of ${of(missing)}, and no archive said at the last sync that it has it`],
        ...damaged.length === 0 ? [] : [`This needs stored audio that is damaged, of ${of(damaged)}. First have all damage found with: `
            + 'sample-library check'],
    ]
    if (reasons.length > 0) {
        const advice = [
            'If another machine has it, this fetches it: sample-library sync --all-versions. Then type the command again',
            ...isAway ? ['What this machine does not hold is not fetched: for that, the sync has to reach an archive that has it, or hold the folder first'] : [],
            ...missing.length === 0 ? [] : troubles,
        ]
        throw new ManagerError('MISSING_CONTENT', [...reasons, ...advice].join('. '), [...missing, ...damaged])
    }
}

export function createNeededAudio({layout, machine, store}: NeededAudioDeps): NeededAudio {
    let word: Promise<ArchivesWord> | null = null
    const ask = (): Promise<ArchivesWord> => word ??= wordOfArchives(layout, machine)

    async function require(records: Records, deltas: readonly SampleDelta[], part: Part): Promise<readonly ContentHash[]> {
        const needed = deltas.map(({after}) => after).filter(({id, content, deleted}) => {
            const current = records.get(id)
            return !current || current.content.hash !== content.hash || (current.deleted && !deleted)
        })
        const isSound = checkOnce(store)
        const look = async (content: Content): Promise<'sound' | 'damaged' | 'awaited' | 'missing'> => {
            if (await store.holds(content)) {
                return await isSound(content.hash) ? 'sound' : 'damaged'
            }
            // One of the wrong size is damaged too, and `sync` has to replace it first.
            return await store.has(content.hash) ? 'damaged' : (await ask()).confirmed.has(content.hash) ? 'awaited' : 'missing'
        }
        const found = await mapLimited(needed, FILES_AT_ONCE, ({content}) => look(content))
        const those = (what: typeof found[number]): readonly SampleRecord[] => needed.filter((_, index) => found[index] === what)
        const missing = those('missing').map(({path}) => path)
        requireAudio(missing, those('damaged').map(({path}) => path), !missing.every(part.holds), missing.length === 0 ? [] : (await ask()).troubles)
        // Audio that comes at this very moment is read before it is placed, as any other.
        return those('sound').map(({content}) => content.hash)
    }

    /** Those of the contents, none of which has a sound copy here, that an archive has. */
    async function awaitedOf(lacking: readonly ContentHash[]): Promise<ReadonlySet<ContentHash>> {
        if (lacking.length === 0) {
            return new Set()
        }
        const {confirmed} = await ask()
        const known = lacking.filter(hash => confirmed.has(hash))
        // Damage has to be found by `check` first, so nobody can say that the next sync fetches it.
        const damaged = await damagedOf(store, known)
        return new Set(known.filter(hash => !damaged.has(hash)))
    }

    /** What a `record` will have recorded of the files with these keys. After that they are no edits any more, and can be replaced. */
    async function recordedOf({operation, ingests}: SeenPlan, keys: ReadonlySet<string>): Promise<RecordedFiles> {
        const nameOf = (source: string): string => path.relative(layout.folder, source).normalize('NFC')
        const those = operation.kind === 'record' ? ingests.filter(({source}) => keys.has(pathKey(nameOf(source)))) : []
        return recordedFrom(layout.folder, those, await mapLimited(those, FILES_AT_ONCE, ({source}) => hashFile(source)))
    }

    async function foresee(plan: SeenPlan, here: Records, {entries}: FolderState, gone: readonly LibraryPath[]): Promise<readonly LibraryPath[]> {
        if (recordsNothing(plan)) {
            return []
        }
        // What a plan takes in is stored by it, and for an import so is everything that the older copy has.
        const taken = new Set(plan.ingests.map(({record}) => record.id))
        const brought = new Set(plan.sources.map(({content}) => content.hash))
        const isGone = new Set(gone)
        const shown = new Set([...entries].filter(([name]) => !isGone.has(name)).map(([, {id, hash}]) => `${id} ${hash}`))
        const behind = [...here.values()].filter(({id, content: {hash}}) => !taken.has(id) && !brought.has(hash) && !shown.has(`${id} ${hash}`))
        const isStored = await mapLimited(behind, FILES_AT_ONCE, ({content}) => store.holds(content))
        const awaited = await awaitedOf(behind.filter((_, index) => !isStored[index]).map(({content}) => content.hash))
        if (awaited.size === 0) {
            return []
        }
        // As the projector does it, since a file of the owner can be in the place of a sample, or its audio.
        const owners = new Set(behind.filter(({content}) => awaited.has(content.hash)).map(({id}) => id))
        const recorded = await recordedOf(plan, new Set([...entries].filter(([, {id}]) => owners.has(id)).map(([name]) => pathKey(name))))
        const {missing} = await makePlan(layout.folder, here.values(), entries, recorded, async ({hash}) => !awaited.has(hash))
        return [...missing].sort()
    }

    async function sortOut(waiting: readonly LibraryPath[], here: Records): Promise<Pick<ApplyResult, 'missing' | 'toFetch'>> {
        if (waiting.length === 0) {
            return {missing: [], toFetch: []}
        }
        const isWaiting = new Set(waiting)
        const hashAt = new Map([...here.values()].filter(({path}) => isWaiting.has(path)).map(({path, content}) => [path, content.hash]))
        const awaited = await awaitedOf([...hashAt.values()])
        const still = [...isWaiting].flatMap(name => {
            const hash = hashAt.get(name)
            return hash === undefined ? [] : [{name, isAwaited: awaited.has(hash)}]
        })
        const those = (isAwaited: boolean): readonly LibraryPath[] => still.filter(each => each.isAwaited === isAwaited).map(({name}) => name)
        return {missing: those(false), toFetch: [...those(true)].sort()}
    }

    return {require, foresee, sortOut}
}
