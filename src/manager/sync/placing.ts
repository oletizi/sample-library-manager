/**
 * What a sample folder has still to get from the store. Where copies do not share their blocks, that takes as much space again as
 * the store does, so it is counted before audio is moved.
 */
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {mapLimited} from "@/manager/files"
import {Part, partOf, partOfMerged} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {foreseeMerge} from "@/manager/merge/history-merger"
import {PendingChanges} from "@/manager/pending-changes"
import {contentsOfSamples, liveOf} from "@/manager/sync/contents"
import {ChangeId, Content, ContentHash, SampleId, SampleRecord} from "@/manager/types"

/**
 * The files that the folder of the receiving machine lacks and gets once these contents are there: one for each sample, so that
 * the same content can be in it many times.
 */
export type StillToPlace = (coming: ReadonlySet<ContentHash>) => Promise<readonly Content[]>

const FILES_AT_ONCE = 8

/** One version of one sample. */
const keyOf = (id: string, hash: ContentHash): string => `${id} ${hash}`
const versionOf = ({id, content: {hash}}: SampleRecord): string => keyOf(id, hash)

/**
 * What a machine shows once it has merged two histories. It is worked out, since a history that does not know of newer changes
 * still has versions that the merge will not bring back. Null if they cannot be merged, so that nothing comes of it.
 */
async function mergedOf(journal: Journal, one: ChangeId, other: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord> | null> {
    try {
        return await foreseeMerge(journal, one, other)
    } catch (e) {
        // Whoever merges them tells of that.
        if (e instanceof ManagerError && (e.code === 'BAD_RECORD' || e.code === 'JOURNAL_REFUSED')) {
            return null
        }
        throw e
    }
}

/** The heads that were received and that ours lacks, and of these only such as no other contains. */
async function newHeads(journal: Journal, own: ChangeId): Promise<readonly ChangeId[]> {
    const heads: ChangeId[] = []
    for (const head of new Set((await journal.received()).values())) {
        if (!await journal.contains(own, head)) {
            heads.push(head)
        }
    }
    const contained = new Set<ChangeId>()
    for (const head of heads) {
        for (const other of heads) {
            if (other !== head && await journal.contains(other, head)) {
                contained.add(head)
            }
        }
    }
    return heads.filter(head => !contained.has(head))
}

/** The library as it will be, and what of it will belong on this machine. */
interface Foreseen {
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    readonly part: Part
}

/** What each history that was received makes of ours, taken alone. One that cannot be merged is left out. */
async function foreseeEach(journal: Journal, machine: string, own: ChangeId): Promise<readonly Foreseen[]> {
    const found: Foreseen[] = []
    for (const head of await newHeads(journal, own)) {
        const records = await mergedOf(journal, own, head)
        if (records !== null) {
            found.push({records, part: await partOfMerged(journal, machine, own, head, records)})
        }
    }
    return found
}

/**
 * What the samples have that will belong here once everything that was received is merged. Only that merge can tell for certain. So a
 * sample is left out if any of the histories has it at a place that does not belong here: if it does in the end, its audio is
 * fetched after the merge.
 */
export async function foreseenHere(journal: Journal, machine: string): Promise<readonly Content[]> {
    const own = await journal.head()
    const foreseen = await foreseeEach(journal, machine, own)
    if (foreseen.length === 0) {
        const records = await journal.records(own)
        return contentsOfSamples((await partOf(journal, machine, own, records)).of(records))
    }
    const away = new Set(foreseen.flatMap(({records, part}) => liveOf(records).filter(({path}) => !part.holds(path)).map(({id}) => id)))
    return contentsOfSamples(foreseen.flatMap(({records, part}) => part.of(records)).filter(({id}) => !away.has(id)))
}

export interface PlacingDeps {
    readonly journal: Journal
    /** The ID of this machine. */
    readonly machine: string
    readonly store: Pick<BlobStore, 'holds'>
    readonly pending: Pick<PendingChanges, 'peekState'>
}

/** For the folder of this machine, also of what is received and not merged yet. Only what belongs here is put there. */
export function placingHere({journal, machine, store, pending}: PlacingDeps): StillToPlace {
    return async coming => {
        const own = await journal.head()
        const records = await journal.records(own)
        const {entries} = await pending.peekState(own, records)
        const shown = new Set([...entries.values()].map(({id, hash}) => keyOf(id, hash)))
        // Its own history first, as the folder follows that before anything is merged.
        const part = await partOf(journal, machine, own, records)
        const wanted = new Map(part.of(records).map(record => [versionOf(record), record.content]))
        for (const {records: merged, part: later} of await foreseeEach(journal, machine, own)) {
            later.of(merged).forEach(record => wanted.set(versionOf(record), record.content))
        }
        const left = [...wanted].filter(([version]) => !shown.has(version)).map(([, content]) => content)
        const isHeld = await mapLimited(left, FILES_AT_ONCE, async content => coming.has(content.hash) || await store.holds(content))
        return left.filter((_, index) => isHeld[index])
    }
}

/**
 * For the folder of a machine that audio is sent to, which shows our samples, merged with its own, once it has synced itself. Its folder is taken to
 * follow its own history as far as it has the audio. `theirs` is the head of that, or null if we do not have it: then only the
 * audio that is coming can be counted. `lacks` is what its store said that it lacks, and `machine` its ID. Only what belongs there
 * by the rules that we know of it is counted.
 */
export function placingThere(journal: Journal, theirs: ChangeId | null, lacks: ReadonlySet<ContentHash>, machine: string): StillToPlace {
    return async coming => {
        const own = await journal.head()
        const merged = theirs === null ? null : await mergedOf(journal, own, theirs)
        if (theirs === null || merged === null) {
            const records = await journal.records(own)
            return (await partOf(journal, machine, own, records)).of(records).filter(({content}) => coming.has(content.hash)).map(({content}) => content)
        }
        const now = await journal.recordsOf(theirs)
        const shown = new Set((await partOf(journal, machine, theirs, now)).of(now).filter(({content}) => !lacks.has(content.hash)).map(versionOf))
        const part = await partOfMerged(journal, machine, own, theirs, merged)
        return part.of(merged).filter(record => !shown.has(versionOf(record)) && (coming.has(record.content.hash) || !lacks.has(record.content.hash)))
            .map(({content}) => content)
    }
}
