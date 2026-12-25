import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {conflictName} from "@/manager/merge/conflict-names"
import {show} from "@/manager/merge/show"
import {ConflictEntry, Field, SampleWrites, Shown, ShownDelta} from "@/manager/merge/types"
import {alteredFields, FIELDS, isLive, loneWrites, lowestPath, readWrites} from "@/manager/merge/writes"
import {ancestors, pathKey} from "@/manager/paths"
import {ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

/** A change being made in a library that has conflicts. */
interface Settling {
    /** The writes as they are so far. */
    readonly samples: ReadonlyMap<SampleId, SampleWrites>
    /** What the owner is to see. */
    readonly expected: ReadonlyMap<SampleId, SampleRecord>
    /** Writes what the owner is to see of a sample that would be shown as `from`, or as nothing. */
    put(id: SampleId, from: SampleRecord | undefined, source: SampleId | undefined): void
    /** Writes these fields of a sample, always with what the owner is to see. */
    write(id: SampleId, fields: Iterable<Field>): void
    /** How many fields have been written. */
    count(): number
}

function startSettling(before: Shown, wanted: readonly SampleRecord[]): Settling {
    const samples = readWrites(before)
    const expected = new Map(before.records)
    wanted.forEach(record => expected.set(record.id, record))
    const written = new Set<string>()

    function write(id: SampleId, fields: Iterable<Field>): void {
        const record = expected.get(id)
        if (record === undefined) {
            throw new ManagerError('BAD_RECORD', `There is no record for the sample ${id}`, [id])
        }
        const lone = loneWrites(record)
        const chosen = new Set(fields)
        const old = samples.get(id) ?? lone
        samples.set(id, {
            path: chosen.has('path') ? lone.path : old.path,
            content: chosen.has('content') ? lone.content : old.content,
            state: chosen.has('state') ? lone.state : old.state,
        })
        chosen.forEach(field => written.add(`${field} ${id}`))
    }

    /** Ends the conflict that a copy came from. Its other copies are then missing, and become samples too. */
    function settleSource(source: SampleId | undefined): void {
        if (source !== undefined && (samples.get(source)?.content.length ?? 0) > 1) {
            write(source, expected.get(source)?.deleted === false ? ['content', 'state'] : ['content'])
        }
    }

    function put(id: SampleId, from: SampleRecord | undefined, source: SampleId | undefined): void {
        const to = expected.get(id)
        if (to === undefined) {
            settleSource(source)            // A copy that nobody was shown.
        } else if (from === undefined || !samples.has(id)) {
            write(id, FIELDS)
            settleSource(before.conflicts.get(id)?.copyOf)
        } else {
            write(id, alteredFields(from, to))
        }
    }

    return {samples, expected, put, write, count: () => written.size}
}

function isShownAs(a: SampleRecord | undefined, b: SampleRecord | undefined): boolean {
    return a !== undefined && b !== undefined && alteredFields(a, b).length === 0
}

function deltaBetween(before: Shown, after: Shown): ShownDelta {
    const conflicts = new Map<SampleId, ConflictEntry | null>()
    for (const [id, entry] of after.conflicts) {
        if (!isDeepStrictEqual(before.conflicts.get(id), entry)) {
            conflicts.set(id, entry)
        }
    }
    for (const id of before.conflicts.keys()) {
        if (!after.conflicts.has(id)) {
            conflicts.set(id, null)
        }
    }
    return {
        records: [...after.records.values()].filter(record => !isShownAs(before.records.get(record.id), record)),
        conflicts,
    }
}

/** A live sample that wants a contested name, which the lowest ID gets. */
interface Waiting {
    readonly id: SampleId
    readonly path: LibraryPath
    readonly hash: ContentHash
    readonly expected: SampleRecord
    /** Whether it wants the name even when it is as expected. */
    readonly isStaying: boolean
    /** Whether writing it can alter what is shown of samples that do not want the name. */
    readonly isFelt: boolean
}

/**
 * Those who want the names whose holders are not to have them, a line for each name with its holder first; or null if
 * more could change when a holder goes than who is next.
 */
function linesFor(now: Shown, {samples, expected}: Settling, wrong: readonly SampleId[]): Waiting[][] | null {
    // A sample with one of these contents may count as the copy of another, for as long as it is live.
    const competing = new Set([...now.conflicts.values()].flatMap(({content = []}) => content.map(c => c.value.hash)))
    const lines = new Map<string, Waiting[]>()
    const claims: {readonly key: string; readonly waiting: Waiting}[] = []
    const altered = new Set(wrong)
    // Everyone else who wants a contested name has an entry.
    for (const id of new Set([...wrong, ...now.conflicts.keys()])) {
        const [writes, shown, to] = [samples.get(id), now.records.get(id), expected.get(id)]
        if (writes === undefined || shown === undefined || to === undefined || !isLive(writes)) {
            continue
        }
        const path = lowestPath(writes)
        const key = pathKey(path)
        const {hash} = shown.content
        claims.push({key, waiting: {
            id, path, hash, expected: to, isStaying: !to.deleted && pathKey(to.path) === key,
            isFelt: writes.content.length > 1 || (to.deleted && competing.has(hash)),
        }})
        if (altered.has(id) && !shown.deleted && shown.path === path) {
            lines.set(key, [])
        }
    }
    claims.forEach(({key, waiting}) => lines.get(key)?.push(waiting))
    // Two IDs that begin alike are given the same name first, so that one may take what the other leaves.
    const alike = new Map<string, number>()
    for (const id of new Set([...claims.map(({waiting}) => waiting.id), ...now.conflicts.keys()])) {
        alike.set(id.slice(0, 8), (alike.get(id.slice(0, 8)) ?? 0) + 1)
    }
    const found = [...lines.values()]
    if (found.some(line => line.some(({id}) => alike.get(id.slice(0, 8)) !== 1))) {
        return null
    }
    return found.map(line => line.sort((a, b) => a.id < b.id ? -1 : 1))
}

/** What to write of a sample while another, or it itself, has the name it wants. Mirrors the rules of `show`. */
function fieldsWhile(holder: Waiting, {id, path, hash, expected, isStaying}: Waiting): readonly Field[] {
    if (id === holder.id || hash === holder.hash) {
        return alteredFields({...expected, path, deleted: id !== holder.id}, expected)
    }
    // Shown under a name made up for it, which is the one expected unless it is not to be seen or to have the name.
    return expected.deleted ? ['path', 'state'] : isStaying ? ['path'] : []
}

/**
 * Does what the next rounds would do, one after the other, for as long as each of them only lets the next in line
 * have a contested name. Without this, many samples that wanted one name would take a round of the library each.
 */
function settleLines(settling: Settling, wrong: readonly SampleId[], start: Waiting[][]): void {
    let lines = start
    for (let isFirst = true; ; isFirst = false) {
        const step = new Map(lines.flatMap(line => line.map(waiting => [waiting, fieldsWhile(line[0], waiting)] as const))
            .filter(([, fields]) => fields.length > 0))
        if (isFirst) {
            const ids = new Set([...step.keys()].map(({id}) => id))
            if (ids.size !== wrong.length || wrong.some(id => !ids.has(id))) {
                return              // Something else is wrong too.
            }
        }
        step.forEach((fields, {id}) => settling.write(id, fields))
        lines = lines.map(line => line.filter(waiting => waiting.isStaying || !step.has(waiting)))
        const isFelt = [...step.keys()].some(waiting => waiting.isFelt)
        const isOver = [...step.keys()].every(waiting => waiting.isStaying)
        // With no one left in a line its name is free, which others may feel.
        if (isFelt || isOver || lines.some(line => line.length === 0)) {
            return
        }
    }
}

/** Writes what the owner was shown wherever something else would be shown now, until nothing would. */
function finish(before: Shown, settling: Settling): ShownDelta {
    const {samples, expected} = settling
    for (;;) {
        const now = show(samples)
        const wrong = [...expected.keys()].filter(id => !isShownAs(now.records.get(id), expected.get(id)))
        for (const id of now.records.keys()) {
            if (!expected.has(id)) {
                wrong.push(id)
            }
        }
        if (wrong.length === 0) {
            return deltaBetween(before, now)
        }
        const last = settling.count()
        const lines = linesFor(now, settling, wrong)
        wrong.forEach(id => settling.put(id, now.records.get(id), now.conflicts.get(id)?.copyOf))
        if (lines !== null) {
            settleLines(settling, wrong, lines)
        }
        // Every round writes a field that no earlier one did, or it would be the same for ever.
        if (settling.count() === last) {
            throw new ManagerError('BAD_RECORD',
                `The sample ${wrong[0]} cannot be shown as it is to be: another has its place`, [wrong[0]])
        }
    }
}

/**
 * What to record for an ordinary change, given the records of the samples that it alters as they are to be. The owner
 * sees nothing else change: where the change would let something else be shown, what was shown is written too, and
 * so the conflicts that it touches are settled as they were shown.
 */
export function settleChange(before: Shown, wanted: readonly SampleRecord[]): ShownDelta {
    const ids = new Set<SampleId>()
    for (const {id} of wanted) {
        if (ids.has(id)) {
            throw new ManagerError('BAD_RECORD', `The change has two records of the sample ${id}`, [id])
        }
        ids.add(id)
    }
    const altered = wanted.filter(record => !isShownAs(before.records.get(record.id), record))
    if (before.conflicts.size === 0) {
        return {records: altered, conflicts: new Map()}
    }
    const settling = startSettling(before, altered)
    altered.forEach(({id}) => settling.put(id, before.records.get(id), undefined))
    return finish(before, settling)
}

/**
 * The samples whose conflicts end with those of the given ones: their copies, their sources, and whatever wants the
 * same name as one of these, or has a name that one of these needs as a folder.
 */
function involved({records, conflicts}: Shown, samples: ReadonlyMap<SampleId, SampleWrites>,
                  ids: ReadonlySet<SampleId>): ReadonlySet<SampleId> {
    const sources = new Set<SampleId>()
    for (const id of ids) {
        if (!records.has(id)) {
            throw new ManagerError('BAD_RECORD', `There is no record for the sample ${id}`, [id])
        }
        sources.add(conflicts.get(id)?.copyOf ?? id)
    }

    /** The key of the path that a live sample or a copy wants, whatever it has. */
    function wantedKey(id: SampleId): string | null {
        const source = conflicts.get(id)?.copyOf
        const writes = samples.get(source ?? id)
        const hash = records.get(id)?.content.hash
        if (writes === undefined || hash === undefined || !isLive(writes)) {
            return null
        }
        const path = lowestPath(writes)
        return pathKey(source === undefined ? path : conflictName(path, hash.slice(0, 8)))
    }

    const found = new Set(sources)
    for (const [id, {copyOf}] of conflicts) {
        if (copyOf !== undefined && sources.has(copyOf)) {
            found.add(id)
        }
    }
    const names = new Set([...found].flatMap(id => {
        const key = wantedKey(id)
        return key === null ? [] : [key, ...ancestors(key)]
    }))
    for (const id of conflicts.keys()) {
        const key = wantedKey(id)
        if (key !== null && names.has(key)) {
            found.add(id)
        }
    }
    return found
}

/**
 * What to record to end the conflicts of these samples as they are shown, with those of their copies and sources, and
 * of the samples that they share a contested name with. No record changes.
 */
export function settleAsShown(before: Shown, ids: ReadonlySet<SampleId>): ShownDelta {
    const settling = startSettling(before, [])
    for (const id of involved(before, settling.samples, ids)) {
        const {copyOf, path, content, state} = before.conflicts.get(id) ?? {id}
        if (copyOf !== undefined) {
            settling.put(id, undefined, undefined)
            continue
        }
        const isEdit = content !== undefined && before.records.get(id)?.deleted === false
        settling.write(id, [
            ...path === undefined ? [] : ['path' as const],
            ...content === undefined ? [] : ['content' as const],
            ...state === undefined && !isEdit ? [] : ['state' as const],
        ])
    }
    return finish(before, settling)
}
