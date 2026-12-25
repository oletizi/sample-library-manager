import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {show} from "@/manager/merge/show"
import {Field, SampleWrites, Shown, Write} from "@/manager/merge/types"
import {FIELDS, readWrites} from "@/manager/merge/writes"
import {ChangeId, SampleId} from "@/manager/types"

/** One side of a merge, since the two histories parted. */
export interface Side {
    readonly shown: Shown
    /** The changes that only this side has. */
    readonly own: ReadonlySet<ChangeId>
    /** For each sample and field written by those, the newest such change. */
    readonly newest: ReadonlyMap<SampleId, ReadonlyMap<Field, ChangeId>>
}

function contradiction(id: SampleId, field: Field, problem: string): ManagerError {
    return new ManagerError('BAD_RECORD', `The two sides of the merge disagree about the ${field} of ${id}: ${problem}`, [id])
}

/** Refuses a side whose entries name changes that do not fit what the two sides are said to have written. */
function checkEntries({shown, own, newest}: Side, other: Side): void {
    for (const [id, entry] of shown.conflicts) {
        for (const field of FIELDS) {
            const changes = (entry[field] ?? []).flatMap(({change}) => change === null ? [] : [change])
            const foreign = changes.find(change => other.own.has(change))
            if (foreign !== undefined) {
                throw contradiction(id, field, `one names the change ${foreign}, which only the other has`)
            }
            // What replaces a write of its own is its own too, so one of them is still there.
            if (changes.length > 0 && changes.some(change => own.has(change)) !== (newest.get(id)?.has(field) ?? false)) {
                throw contradiction(id, field, 'the changes that one names are not those that it wrote it in')
            }
        }
    }
}

/**
 * Writes of a field that the side has written, by their changes. A lone one has replaced all others, so it was made
 * by the newest change.
 */
function byChange<T>(id: SampleId, field: Field, writes: readonly Write<T>[], newest: ChangeId,
                     {own}: Side): ReadonlyMap<ChangeId, Write<T>> {
    if (!own.has(newest)) {
        throw contradiction(id, field, `${newest} is said to be the newest change of a side that does not have it alone`)
    }
    return new Map(writes.map(({value, change}) => {
        const known = change ?? newest
        return [known, {value, change: known}]
    }))
}

function isSame<T>(a: readonly Write<T>[], b: readonly Write<T>[]): boolean {
    return a.length === b.length && a.every(({value, change}, n) =>
        change === b[n].change && (value === b[n].value || isDeepStrictEqual(value, b[n].value)))
}

/** Refuses a sample that only this side has, unless it was made since the histories parted. */
function checkMade(id: SampleId, {newest}: Side): void {
    const written = newest.get(id)
    const missing = FIELDS.find(field => written?.has(field) !== true)
    if (missing !== undefined) {
        throw contradiction(id, missing, 'only one has the sample, but is not said to have written it')
    }
}

/** Keeps each write that both sides have, or that the other side has never seen. */
function mergeField<T>(id: SampleId, field: Field, ours: Side, a: readonly Write<T>[],
                       theirs: Side, b: readonly Write<T>[]): readonly Write<T>[] {
    const newestOfOurs = ours.newest.get(id)?.get(field)
    const newestOfTheirs = theirs.newest.get(id)?.get(field)
    if (newestOfOurs === undefined) {
        if (newestOfTheirs === undefined && !isSame(a, b)) {
            throw contradiction(id, field, 'it differs, but neither is said to have written it')
        }
        return b
    }
    if (newestOfTheirs === undefined) {
        return a
    }
    const mine = byChange(id, field, a, newestOfOurs, ours)
    const others = byChange(id, field, b, newestOfTheirs, theirs)
    const kept: Write<T>[] = []
    for (const [change, write] of mine) {
        const same = others.get(change)
        if (same !== undefined && !isDeepStrictEqual(same, write)) {
            throw contradiction(id, field, `they have different values for the change ${change}`)
        }
        if (same !== undefined || ours.own.has(change)) {
            kept.push(write)
        }
    }
    for (const [change, write] of others) {
        if (theirs.own.has(change)) {
            kept.push(write)
        }
    }
    return kept
}

/**
 * The library of a machine that has the changes of both sides. It depends only on which changes those are, not on
 * the order in which machines merged, nor on which side is whose.
 */
export function mergeSides(ours: Side, theirs: Side): Shown {
    checkEntries(ours, theirs)
    checkEntries(theirs, ours)
    const [mine, others] = [readWrites(ours.shown), readWrites(theirs.shown)]
    const merged = new Map<SampleId, SampleWrites>()
    for (const [id, a] of mine) {
        const b = others.get(id)
        if (b === undefined) {
            checkMade(id, ours)
        }
        merged.set(id, b === undefined ? a : {
            path: mergeField(id, 'path', ours, a.path, theirs, b.path),
            content: mergeField(id, 'content', ours, a.content, theirs, b.content),
            state: mergeField(id, 'state', ours, a.state, theirs, b.state),
        })
    }
    for (const [id, b] of others) {
        if (!mine.has(id)) {
            checkMade(id, theirs)
            merged.set(id, b)
        }
    }
    return show(merged)
}
