import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {Field, SampleWrites, ShownSamples, Write} from "@/manager/merge/types"
import {LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export const FIELDS: readonly Field[] = ['path', 'content', 'state']

export function isLive({state}: SampleWrites): boolean {
    return state.some(({value}) => value === 'live')
}

/** The path that a sample is to have if nothing else is in the way. */
export function lowestPath({path}: SampleWrites): LibraryPath {
    return path.reduce((lowest, {value}) => value < lowest ? value : lowest, path[0].value)
}

function lone<T>(value: T): readonly Write<T>[] {
    return [{value, change: null}]
}

/** The writes of a sample that is just what its record says. */
export function loneWrites({path, content, deleted}: SampleRecord): SampleWrites {
    return {path: lone(path), content: lone(content), state: lone(deleted ? 'deleted' : 'live')}
}

/**
 * The writes that a library shows the result of. Copies that exist only while a conflict does are left out: they
 * are no samples of their own, and their content is among the writes of their source.
 */
export function readWrites({records, conflicts}: ShownSamples): Map<SampleId, SampleWrites> {
    for (const [id, {copyOf}] of conflicts) {
        if (!records.has(id)) {
            throw new ManagerError('BAD_RECORD', `There is a conflict entry but no record for the sample ${id}`, [id])
        }
        if (copyOf !== undefined && !records.has(copyOf)) {
            throw new ManagerError('BAD_RECORD', `${id} is a copy of ${copyOf}, which has no record`, [id])
        }
    }
    const samples = new Map<SampleId, SampleWrites>()
    for (const [id, record] of records) {
        const entry = conflicts.get(id)
        if (entry?.copyOf !== undefined) {
            continue
        }
        const {path, content, state} = loneWrites(record)
        samples.set(id, {
            path: entry?.path ?? path, content: entry?.content ?? content, state: entry?.state ?? state,
        })
    }
    return samples
}

/** The fields in which a sample is shown differently, or that an edit writes: that of a live sample says it lives. */
export function alteredFields(from: SampleRecord, to: SampleRecord): readonly Field[] {
    const isEdited = from.content.hash !== to.content.hash || from.content.size !== to.content.size
    return [
        ...from.path === to.path ? [] : ['path' as const],
        ...isEdited ? ['content' as const] : [],
        ...from.deleted !== to.deleted || (isEdited && !to.deleted) ? ['state' as const] : [],
    ]
}

/**
 * The fields of a sample that an ordinary change wrote, told from the library before and after it: those it altered,
 * and those it ended a conflict about. A copy that exists only while a conflict does has written nothing, and one
 * that has become a sample of its own has written everything.
 */
export function writtenFields(before: ShownSamples, after: ShownSamples, id: SampleId): ReadonlySet<Field> {
    const to = after.records.get(id)
    if (to === undefined) {
        throw new ManagerError('BAD_RECORD', `An ordinary change does not leave the sample ${id} without a record`, [id])
    }
    const [earlier, later] = [before.conflicts.get(id), after.conflicts.get(id)]
    if (later?.copyOf !== undefined) {
        return new Set()
    }
    const from = before.records.get(id)
    if (from === undefined || earlier?.copyOf !== undefined) {
        return new Set(FIELDS)
    }
    const written = new Set(alteredFields(from, to))
    for (const field of FIELDS) {
        if (!isDeepStrictEqual(earlier?.[field], later?.[field])) {
            written.add(field)
        }
    }
    if (written.has('content') && !to.deleted) {
        written.add('state')
    }
    return written
}
