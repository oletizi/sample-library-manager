/** Conflicts as the owner is told of them, and which of them end when what is shown is accepted. */
import {ManagerError} from "@/manager/errors"
import {Journal} from "@/manager/journal/git-journal"
import {settleAsShown} from "@/manager/merge/settle"
import {findCopy} from "@/manager/merge/show"
import {ConflictEntry, SampleWrites, ShownSamples, ShownDelta} from "@/manager/merge/types"
import {isLive, lowestPath, readWrites} from "@/manager/merge/writes"
import {ancestors, isUnder, pathKey} from "@/manager/paths"
import {Conflict, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

/** A conflict with the sample that it is about. A sample has at most one of each kind. */
interface Found {
    readonly id: SampleId
    readonly conflict: Conflict
}

const KINDS: readonly Conflict['kind'][] = ['edited-twice', 'moved-twice', 'name-taken', 'same-sample', 'edited-and-deleted']

/** The same order on every machine, whatever its language. */
function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

function byPath({id: a, conflict: one}: Found, {id: b, conflict: other}: Found): number {
    return compare(one.path, other.path) || KINDS.indexOf(one.kind) - KINDS.indexOf(other.kind) || compare(a, b)
}

function bad(id: SampleId, problem: string): ManagerError {
    return new ManagerError('BAD_RECORD', `The history does not fit together: ${problem}. Run: sample-library check`, [id])
}

/** Who has each of these names: the sample at that path or, if it is a folder, the first sample in it. */
function findHolders(records: ShownSamples['records'], names: ReadonlySet<string>): ReadonlyMap<string, LibraryPath> {
    const holders = new Map<string, LibraryPath>()
    if (names.size === 0) {
        return holders
    }
    for (const {path, deleted} of records.values()) {
        if (deleted) {
            continue
        }
        const key = pathKey(path)
        for (const name of [key, ...ancestors(key)]) {
            const earlier = holders.get(name)
            if (names.has(name) && (earlier === undefined || path < earlier)) {
                holders.set(name, path)
            }
        }
    }
    return holders
}

/** A sample that is live, though it may be shown as deleted because another has its place and content. */
interface Contested {
    readonly id: SampleId
    readonly entry: ConflictEntry
    readonly record: SampleRecord
    readonly writes: SampleWrites
    /** Not the path that it is shown at, if another sample or a folder has that. */
    readonly wanted: LibraryPath
}

/** Leaves out the copies, which their source tells of, and samples that are deleted whichever write counts. */
function findContested({records, conflicts}: ShownSamples, samples: ReadonlyMap<SampleId, SampleWrites>): readonly Contested[] {
    const found: Contested[] = []
    for (const [id, entry] of conflicts) {
        const [record, writes] = [records.get(id), samples.get(id)]
        if (record !== undefined && writes !== undefined && isLive(writes)) {
            found.push({id, entry, record, writes, wanted: lowestPath(writes)})
        }
    }
    return found
}

function findConflicts(shown: ShownSamples): readonly Found[] {
    if (shown.conflicts.size === 0) {
        return []
    }
    const {records, conflicts} = shown
    const samples = readWrites(shown)
    const contested = findContested(shown, samples)
    const isRenamed = ({record, wanted}: Contested): boolean => !record.deleted && record.path !== wanted
    const holders = findHolders(records, new Set(contested.filter(isRenamed).map(({wanted}) => pathKey(wanted))))

    function recordOf(id: SampleId): SampleRecord {
        const record = records.get(id)
        if (record === undefined) {
            throw bad(id, `the sample ${id} is missing`)
        }
        return record
    }

    /** Where the owner finds a sample, which may be shown as another one. */
    function placeOf(id: SampleId): LibraryPath {
        return recordOf(conflicts.get(id)?.sameAs ?? id).path
    }

    /** Where the owner finds one of the contents of a sample. */
    function placeOfContent(id: SampleId, hash: ContentHash): LibraryPath {
        return recordOf(id).content.hash === hash ? placeOf(id) : placeOfContent(findCopy(samples, id, hash), hash)
    }

    const found: Found[] = []
    const shared = new Set<SampleId>()
    for (const sample of contested) {
        const {id, entry: {sameAs}, record, writes, wanted} = sample
        const path = placeOf(id)
        const tell = (conflict: Conflict, about = id) => found.push({id: about, conflict})

        const contents = new Set(writes.content.map(({value}) => value.hash))
        contents.delete(record.content.hash)
        if (contents.size > 0) {
            tell({kind: 'edited-twice', path, copies: [...contents].map(hash => placeOfContent(id, hash)).sort(compare)})
        }
        // The place that it was to have, if it is not there, is told of as a name that is taken.
        // A sample that is shown as another one is at the place of that one, however it is spelled.
        const isHere = (place: LibraryPath): boolean => place === wanted || place === record.path
            || (sameAs !== undefined && pathKey(place) === pathKey(path))
        const others = [...new Set(writes.path.map(({value}) => value))].filter(place => !isHere(place))
        if (others.length > 0) {
            tell({kind: 'moved-twice', path, others: others.sort(compare)})
        }
        if (isRenamed(sample)) {
            const holder = holders.get(pathKey(wanted))
            if (holder === undefined) {
                throw bad(id, `nothing has the name ${JSON.stringify(wanted)}, which ${JSON.stringify(path)} was to have`)
            }
            tell({kind: 'name-taken', path, wanted, holder})
        }
        // However many are shown as one sample, the owner sees one.
        if (sameAs !== undefined && !shared.has(sameAs)) {
            shared.add(sameAs)
            tell({kind: 'same-sample', path}, sameAs)
        }
        if (writes.state.some(({value}) => value === 'deleted')) {
            tell({kind: 'edited-and-deleted', path})
        }
    }
    return found.sort(byPath)
}

/** What the owner is to be told of, sorted by path. Writes that say the same are no conflict, whoever made them. */
export function describeConflicts(shown: ShownSamples): readonly Conflict[] {
    return findConflicts(shown).map(({conflict}) => conflict)
}

/** Whether a conflict is at or below a path: where one of its versions is shown, or the name that was taken. */
export function isConflictUnder(conflict: Conflict, folder: LibraryPath): boolean {
    const places = [
        conflict.path,
        ...conflict.kind === 'edited-twice' ? conflict.copies : [],
        ...conflict.kind === 'name-taken' ? [conflict.wanted] : [],
    ]
    return places.some(place => isUnder(place, folder))
}

/** The sample of which a conflict copy is shown at exactly this path, or null if there is no copy. */
export async function copiedSampleAt(journal: Journal, path: LibraryPath): Promise<SampleId | null> {
    const head = await journal.head()
    const copies = [...(await journal.conflicts(head)).values()].filter(({copyOf}) => copyOf !== undefined)
    if (copies.length === 0) {
        return null
    }
    const records = await journal.records(head)
    const isThere = (name: LibraryPath | undefined): boolean => name !== undefined && pathKey(name) === pathKey(path)
    return copies.find(({id}) => isThere(records.get(id)?.path))?.copyOf ?? null
}

/** What to record to accept what is shown, and every conflict that this ends. */
export interface Resolution {
    readonly changed: ShownDelta
    readonly settles: readonly Conflict[]
}

/**
 * Accepts what is shown at or below a path. Conflicts elsewhere can end with those, if they share a name or a sample.
 * Which ones do is told by comparing the library before and after, so none can end unnoticed.
 */
export function resolveUnder(shown: ShownSamples, folder: LibraryPath): Resolution {
    const before = findConflicts(shown)
    const chosen = before.filter(({conflict}) => isConflictUnder(conflict, folder))
    const changed = settleAsShown(shown, new Set(chosen.map(({id}) => id)))
    const conflicts = new Map(shown.conflicts)
    for (const [id, entry] of changed.conflicts) {
        if (entry === null) {
            conflicts.delete(id)
        } else {
            conflicts.set(id, entry)
        }
    }
    const keyOf = ({id, conflict: {kind}}: Found): string => `${kind} ${id}`
    const left = new Set(findConflicts({records: shown.records, conflicts}).map(keyOf))
    return {changed, settles: before.filter(found => !left.has(keyOf(found))).map(({conflict}) => conflict)}
}
