/**
 * What a sample folder has still to get from the store. Where copies do not share their blocks, that takes as much space again as
 * the store does, so it is counted before audio is moved.
 */
import {BlobStore} from "@/manager/blob-store"
import {mapLimited} from "@/manager/files"
import {Journal} from "@/manager/journal/git-journal"
import {PendingChanges} from "@/manager/pending-changes"
import {liveOf} from "@/manager/sync/contents"
import {ChangeId, Content, ContentHash, SampleRecord} from "@/manager/types"

/**
 * The files that the folder of the receiving machine lacks and gets once these contents are there: one for each sample, so that
 * the same content can be in it many times.
 */
export type StillToPlace = (coming: ReadonlySet<ContentHash>) => Promise<readonly Content[]>

const FILES_AT_ONCE = 8

/** One version of one sample. */
const keyOf = (id: string, hash: ContentHash): string => `${id} ${hash}`
const versionOf = ({id, content: {hash}}: SampleRecord): string => keyOf(id, hash)

/** For the folder of this machine, also of what is received and not merged yet. */
export function placingHere(journal: Journal, store: Pick<BlobStore, 'holds'>, pending: Pick<PendingChanges, 'peekState'>): StillToPlace {
    /** Those that this history lacks. What is in it already would count old versions, which nobody will place. */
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
        const wanted = new Map(liveOf(records).map(record => [versionOf(record), record.content]))
        for (const head of await newHeads(own)) {
            liveOf(await journal.recordsOf(head)).forEach(record => wanted.set(versionOf(record), record.content))
        }
        const left = [...wanted].filter(([version]) => !shown.has(version)).map(([, content]) => content)
        const isHeld = await mapLimited(left, FILES_AT_ONCE, async content => coming.has(content.hash) || await store.holds(content))
        return left.filter((_, index) => isHeld[index])
    }
}

/**
 * For the folder of a machine that audio is sent to, which shows our samples once it has synced itself. Its folder is taken to
 * follow its own history as far as it has the audio. `theirs` is the head of that, or null if we do not have it: then only the
 * audio that is coming can be counted. `lacks` is what its store said that it lacks.
 */
export function placingThere(journal: Journal, theirs: ChangeId | null, lacks: ReadonlySet<ContentHash>): StillToPlace {
    return async coming => {
        const wanted = liveOf(await journal.records())
        if (theirs === null) {
            return wanted.filter(({content}) => coming.has(content.hash)).map(({content}) => content)
        }
        const shown = new Set(liveOf(await journal.recordsOf(theirs)).filter(({content}) => !lacks.has(content.hash)).map(versionOf))
        return wanted.filter(record => !shown.has(versionOf(record)) && (coming.has(record.content.hash) || !lacks.has(record.content.hash)))
            .map(({content}) => content)
    }
}
