import {isDeepStrictEqual} from "node:util"
import {settleChange} from "@/manager/merge/settle"
import {show} from "@/manager/merge/show"
import {ConflictEntry, Field, SampleWrites, ShownSamples, ShownDelta, Write} from "@/manager/merge/types"
import {readWrites, writtenFields} from "@/manager/merge/writes"
import {SampleId, SampleRecord} from "@/manager/types"

export const FIELDS: readonly Field[] = ['path', 'content', 'state']

export function applied({records, conflicts}: ShownSamples, delta: ShownDelta): ShownSamples {
    const nextRecords = new Map(records)
    const nextConflicts = new Map(conflicts)
    delta.records.forEach(record => nextRecords.set(record.id, record))
    for (const [id, entry] of delta.conflicts) {
        if (entry === null) {
            nextConflicts.delete(id)
        } else {
            nextConflicts.set(id, entry)
        }
    }
    return {records: nextRecords, conflicts: nextConflicts}
}

/** The fields that each sample or copy of a library is told to have written, without those that wrote none. */
export function allWritten(before: ShownSamples, after: ShownSamples): Map<SampleId, Set<Field>> {
    return new Map([...after.records.keys()].map(id => [id, new Set(writtenFields(before, after, id))] as const)
        .filter(([, fields]) => fields.size > 0))
}

/** toEqual, but fast when nothing is wrong. */
export function expectSame(actual: unknown, expected: unknown): void {
    if (!isDeepStrictEqual(actual, expected)) {
        expect(actual).toEqual(expected)
        throw new Error('The two differ in a way that toEqual does not see')
    }
}

function differing<T>(before: ReadonlyMap<SampleId, T>, after: ReadonlyMap<SampleId, T>): SampleId[] {
    return [...new Set([...before.keys(), ...after.keys()])]
        .filter(id => !isDeepStrictEqual(before.get(id), after.get(id))).sort()
}

/**
 * What must hold after every change: the owner sees what they saw before, with what they asked for put in; a field
 * that was not written keeps its writes, and one that was has a single write; and the delta says what differs, no more.
 */
export function expectOnlyAsked(before: ShownSamples, wanted: readonly SampleRecord[], delta: ShownDelta): ShownSamples {
    const after = applied(before, delta)
    expectSame(after.records, new Map([...before.records, ...wanted.map(record => [record.id, record] as const)]))
    // The journal holds what these writes show.
    expectSame(show(readWrites(after)), after)
    const [earlier, later] = [readWrites(before), readWrites(after)]
    for (const [id, writes] of later) {
        const written = writtenFields(before, after, id)
        for (const field of FIELDS) {
            const now: readonly Write<unknown>[] = writes[field]
            if (written.has(field)) {
                expectSame({id, field, count: now.length, change: now[0].change}, {id, field, count: 1, change: null})
            } else {
                expectSame({id, field, now}, {id, field, now: earlier.get(id)?.[field]})
            }
        }
    }
    expectSame(delta.records.map(({id}) => id).sort(), differing(before.records, after.records))
    expectSame([...delta.conflicts.keys()].sort(), differing<ConflictEntry>(before.conflicts, after.conflicts))
    expect(delta.dropped).toBeUndefined()
    return after
}

export function changed(before: ShownSamples, ...wanted: readonly SampleRecord[]) {
    const delta = settleChange(before, wanted)
    const after = expectOnlyAsked(before, wanted, delta)
    return {delta, after, written: (id: SampleId) => [...writtenFields(before, after, id)].sort()}
}

/**
 * The reference model's `change`, step by step. It keeps count of what it writes, where writtenFields has to read
 * that from the journal.
 */
export function settleByModel(before: ShownSamples, wanted: readonly SampleRecord[]) {
    const first = readWrites(before)
    const next = new Map<SampleId, SampleWrites>(first)
    const expected = new Map<SampleId, SampleRecord>([...before.records, ...wanted.map(r => [r.id, r] as const)])
    const tried = new Map<SampleId, Set<Field>>()

    function write(id: SampleId, field: Field): void {
        const record = expected.get(id)
        if (record === undefined) {
            throw new Error(`Nothing is expected of ${id}`)
        }
        const lone: SampleWrites = {
            path: [{value: record.path, change: null}],
            content: [{value: record.content, change: null}],
            state: [{value: record.deleted ? 'deleted' : 'live', change: null}],
        }
        next.set(id, {...next.get(id) ?? lone, [field]: lone[field]})
        tried.set(id, (tried.get(id) ?? new Set<Field>()).add(field))
    }

    function settleSource(source: SampleId | undefined): void {
        if (source !== undefined && (next.get(source)?.content.length ?? 0) > 1) {
            write(source, 'content')
            if (expected.get(source)?.deleted === false) {
                write(source, 'state')
            }
        }
    }

    function put(id: SampleId, from: SampleRecord | undefined, source: SampleId | undefined): void {
        const to = expected.get(id)
        if (to === undefined) {
            return settleSource(source)
        }
        if (from === undefined || !next.has(id)) {
            FIELDS.forEach(field => write(id, field))
            return settleSource(before.conflicts.get(id)?.copyOf)
        }
        if (from.path !== to.path) write(id, 'path')
        if (from.deleted !== to.deleted) write(id, 'state')
        if (from.content.hash !== to.content.hash) {
            write(id, 'content')
            if (!to.deleted) write(id, 'state')
        }
    }

    wanted.filter(record => !isDeepStrictEqual(record, before.records.get(record.id)))
        .forEach(({id}) => put(id, before.records.get(id), undefined))
    for (let rounds = 1; ; rounds++) {
        const now = show(next)
        const wrong = [...new Set([...now.records.keys(), ...expected.keys()])]
            .filter(id => !isDeepStrictEqual(now.records.get(id), expected.get(id)))
        if (wrong.length === 0) {
            const written = new Map<SampleId, Set<Field>>()
            for (const [id, fields] of tried) {
                // One that ends as it began was not written, but an edit of a live sample also says that it lives.
                const real = new Set([...fields].filter(field => !isDeepStrictEqual(
                    [first.get(id)?.[field], shownValue(before, id, field)],
                    [next.get(id)?.[field], shownValue(now, id, field)])))
                if (first.has(id) && real.has('content') && expected.get(id)?.deleted === false) {
                    real.add('state')
                }
                if (!first.has(id)) {
                    FIELDS.forEach(field => real.add(field))
                }
                if (real.size > 0) written.set(id, real)
            }
            return {after: now, written, rounds}
        }
        if (rounds > 5000) {
            throw new Error('Settling does not end')
        }
        wrong.forEach(id => put(id, now.records.get(id), now.conflicts.get(id)?.copyOf))
    }
}

function shownValue({records}: ShownSamples, id: SampleId, field: Field): unknown {
    const record = records.get(id)
    return field === 'state' ? record?.deleted : record?.[field]
}
