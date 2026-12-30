import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {conflictName} from "@/manager/merge/conflict-names"
import {show} from "@/manager/merge/show"
import {ConflictEntry, Field, SampleWrites, ShownSamples, ShownDelta} from "@/manager/merge/types"
import {alteredFields, FIELDS, isLive, loneWrites, lowestPath, readWrites} from "@/manager/merge/writes"
import {ancestors, pathKey} from "@/manager/paths"
import {SampleId, SampleRecord} from "@/manager/types"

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

function startSettling(before: ShownSamples, wanted: readonly SampleRecord[]): Settling {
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

function deltaBetween(before: ShownSamples, after: ShownSamples): ShownDelta {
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

/**
 * Writes what the owner was shown wherever something else would be shown now, until nothing would.
 *
 * Each round works out the whole library. When the holder of a contested name goes, that is one round for each sample
 * waiting for the name, as each in turn would get it. That is acceptable because hardly more samples wait for one
 * name than there are machines.
 *
 * Every sample that is wrong in a round is written, though another write of the same round might have put it right.
 * So now and then a conflict ends that could have been left alone. What is shown is right all the same.
 */
function finish(before: ShownSamples, settling: Settling): ShownDelta {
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
        wrong.forEach(id => settling.put(id, now.records.get(id), now.conflicts.get(id)?.copyOf))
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
export function settleChange(before: ShownSamples, wanted: readonly SampleRecord[]): ShownDelta {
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
function involved({records, conflicts}: ShownSamples, samples: ReadonlyMap<SampleId, SampleWrites>,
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
export function settleAsShown(before: ShownSamples, ids: ReadonlySet<SampleId>): ShownDelta {
    const settling = startSettling(before, [])
    for (const id of involved(before, settling.samples, ids)) {
        const {copyOf, path, content, state} = before.conflicts.get(id) ?? {id}
        if (copyOf !== undefined) {
            settling.put(id, undefined, undefined)
            continue
        }
        settling.write(id, [
            ...path === undefined ? [] : ['path' as const],
            ...content === undefined ? [] : ['content' as const],
            ...state === undefined ? [] : ['state' as const],
        ])
    }
    return finish(before, settling)
}
