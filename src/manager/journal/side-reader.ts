import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {changesSince, LoggedChange} from "@/manager/journal/altered-files"
import {CONFLICTS, Entry, HOLDINGS, isIn, Kind, readEntry, readObjects, readShown, RECORDS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {lookedUp} from "@/manager/journal/sample-reader"
import {readLastWrites} from "@/manager/journal/written-rules"
import {Side} from "@/manager/merge/merge"
import {ConflictEntry, Field, ShownSamples} from "@/manager/merge/types"
import {writtenFields} from "@/manager/merge/writes"
import {UUID} from "@/manager/record"
import {ChangeId, SampleId, SampleRecord} from "@/manager/types"

/** A text to read. One that is looked up by its name in a change's tree may turn out not to be there. */
interface Wanted extends Entry {
    readonly isLookedUp: boolean
}

/** One of a sample's two files, before and after a change. */
interface Versions {
    readonly before: Wanted | null
    readonly after: Wanted | null
}

/** A sample of which a change altered the record, the conflict entry or both. */
interface Altered {
    readonly change: ChangeId
    readonly id: SampleId
    readonly record: Versions
    readonly entry: Versions
}

/** The versions of one file. What the change left alone is not in the log, and is read from the change's own tree. */
function versionsOf(kind: Kind<unknown>, {id: change, files}: LoggedChange, id: SampleId): Versions {
    const altered = files.get(kind.fileOf(id))
    if (altered === undefined) {
        const same = {...lookedUp(kind, {id, at: change}), isLookedUp: true}
        return {before: same, after: same}
    }
    const {before, after} = altered
    return {before: before && {...before, isLookedUp: false}, after: after && {...after, isLookedUp: false}}
}

function* alteredSamples(changes: readonly LoggedChange[]): Generator<Altered> {
    for (const change of changes) {
        const ids = new Set<SampleId>()
        for (const file of change.files.keys()) {
            if (isIn(HOLDINGS, file)) {
                continue
            }
            const id = path.posix.basename(file)
            // The ID becomes part of the names that git is asked for.
            if (!UUID.test(id) || (file !== RECORDS.fileOf(id) && file !== CONFLICTS.fileOf(id))) {
                throw new ManagerError('BAD_RECORD',
                    `Change ${change.id} alters ${JSON.stringify(file)}, which is no record, conflict entry or file of rules`, [file])
            }
            ids.add(id)
        }
        for (const id of ids) {
            yield {
                change: change.id, id,
                record: versionsOf(RECORDS, change, id), entry: versionsOf(CONFLICTS, change, id),
            }
        }
    }
}

/**
 * One side of a merge: the library at `head`, the ordinary changes that `other` lacks, and for each sample and field
 * the newest of those that wrote it. Merges are left out, as they write nothing, but not what they brought. For the
 * rules of each machine it has the last writes of all its history.
 */
export async function readSide(git: Git, head: ChangeId, other: ChangeId): Promise<Side> {
    const changes = await changesSince(git, [other], head, ['--no-merges'])
    const altered = [...alteredSamples(changes)]
    const wanted = new Map<string, Wanted>()
    for (const {record, entry} of altered) {
        for (const version of [record.before, record.after, entry.before, entry.after]) {
            if (version !== null) {
                wanted.set(version.oid, version)
            }
        }
    }
    const texts = new Map<string, Buffer | null>()
    for (const [{oid}, bytes] of await readObjects(git, [...wanted.values()])) {
        texts.set(oid, bytes)
    }

    function parsed<T>(kind: Kind<T>, id: SampleId, version: Wanted | null): ReadonlyMap<SampleId, T> {
        const bytes = version === null ? null : texts.get(version.oid) ?? null
        return version === null || (bytes === null && version.isLookedUp)
            ? new Map() : new Map([[id, readEntry(kind, version, bytes)]])
    }

    function shown(id: SampleId, record: Wanted | null, entry: Wanted | null): ShownSamples {
        return {
            records: parsed<SampleRecord>(RECORDS, id, record),
            conflicts: parsed<ConflictEntry>(CONFLICTS, id, entry),
        }
    }

    const newest = new Map<SampleId, Map<Field, ChangeId>>()
    // The newest come first, so a change that is already there stays.
    for (const {change, id, record, entry} of altered) {
        const written = writtenFields(shown(id, record.before, entry.before), shown(id, record.after, entry.after), id)
        if (written.size === 0) {
            continue
        }
        const fields = newest.get(id) ?? new Map<Field, ChangeId>()
        newest.set(id, fields)
        for (const field of written) {
            if (!fields.has(field)) {
                fields.set(field, change)
            }
        }
    }
    return {
        shown: await readShown(git, head), own: new Set(changes.map(({id}) => id)), newest,
        holdings: await readLastWrites(git, head),
    }
}
