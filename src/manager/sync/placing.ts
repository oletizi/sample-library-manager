/**
 * What a sample folder has still to get from the store. Where copies do not share their blocks, that takes as much space again as
 * the store does, so it is counted before audio is moved.
 */
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {mapLimited} from "@/manager/files"
import {partOf, partOfMerged} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {foreseeMerge} from "@/manager/merge/history-merger"
import {PendingChanges} from "@/manager/pending-changes"
import {liveOf} from "@/manager/sync/contents"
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

export interface PlacingDeps {
    readonly journal: Journal
    /** The ID of this machine. */
    readonly machine: string
    readonly store: Pick<BlobStore, 'holds'>
    readonly pending: Pick<PendingChanges, 'peekState'>
}

/** For the folder of this machine, also of what is received and not merged yet. Only what belongs here is put there. */
export function placingHere({journal, machine, store, pending}: PlacingDeps): StillToPlace {
    /** Those that this history lacks, and of these only such as no other contains. */
    async function newHeads(own: ChangeId): Promise<readonly ChangeId[]> {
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

    return async coming => {
        const own = await journal.head()
        const records = await journal.records(own)
        const {entries} = await pending.peekState(own, records)
        const shown = new Set([...entries.values()].map(({id, hash}) => keyOf(id, hash)))
        // Its own history first, as the folder follows that before anything is merged.
        const part = await partOf(journal, machine, own, records)
        const wanted = new Map(part.of(records).map(record => [versionOf(record), record.content]))
        for (const head of await newHeads(own)) {
            const merged = await mergedOf(journal, own, head)
            const later = merged === null ? [] : (await partOfMerged(journal, machine, own, head, merged)).of(merged)
            later.forEach(record => wanted.set(versionOf(record), record.content))
        }
        const left = [...wanted].filter(([version]) => !shown.has(version)).map(([, content]) => content)
        const isHeld = await mapLimited(left, FILES_AT_ONCE, async content => coming.has(content.hash) || await store.holds(content))
        return left.filter((_, index) => isHeld[index])
    }
}

/**
 * For the folder of a machine that audio is sent to, which shows our samples, merged with its own, once it has synced itself. Its folder is taken to
 * follow its own history as far as it has the audio. `theirs` is the head of that, or null if we do not have it: then only the
 * audio that is coming can be counted. `lacks` is what its store said that it lacks.
 */
export function placingThere(journal: Journal, theirs: ChangeId | null, lacks: ReadonlySet<ContentHash>): StillToPlace {
    return async coming => {
        const own = await journal.head()
        const merged = theirs === null ? null : await mergedOf(journal, own, theirs)
        if (theirs === null || merged === null) {
            return liveOf(await journal.records(own)).filter(({content}) => coming.has(content.hash)).map(({content}) => content)
        }
        const shown = new Set(liveOf(await journal.recordsOf(theirs)).filter(({content}) => !lacks.has(content.hash)).map(versionOf))
        return liveOf(merged).filter(record => !shown.has(versionOf(record)) && (coming.has(record.content.hash) || !lacks.has(record.content.hash)))
            .map(({content}) => content)
    }
}
