import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {Rules} from "@/manager/holding/rules"
import {mergeHoldings} from "@/manager/merge/merge-holdings"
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
    /** For each machine whose rules were written by those, the newest rules; null if they were removed. */
    readonly holdings: ReadonlyMap<string, Rules | null>
}

function contradiction(id: SampleId, field: Field, problem: string): ManagerError {
    return new ManagerError('BAD_RECORD', `The two sides of the merge disagree about the ${field} of ${id}: ${problem}`, [id])
}

/** Refuses a side said to have written what it does not have, or in a change that it does not have alone. */
function checkNewest({own, newest}: Side, samples: ReadonlyMap<SampleId, SampleWrites>): void {
    for (const [id, changes] of newest) {
        for (const [field, change] of changes) {
            if (!samples.has(id)) {
                throw contradiction(id, field, 'one is said to have written it, but does not have the sample')
            }
            if (!own.has(change)) {
                throw contradiction(id, field, `${change} is said to be the newest change of a side that does not have it alone`)
            }
        }
    }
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
function byChange<T>(writes: readonly Write<T>[], newest: ChangeId): ReadonlyMap<ChangeId, Write<T>> {
    return new Map(writes.map(({value, change}) => {
        const known = change ?? newest
        return [known, {value, change: known}]
    }))
}

function isSameWrite<T>(a: Write<T>, b: Write<T>): boolean {
    return a.change === b.change && (a.value === b.value || isDeepStrictEqual(a.value, b.value))
}

function isSame<T>(a: readonly Write<T>[], b: readonly Write<T>[]): boolean {
    return a.length === b.length && a.every((write, n) => isSameWrite(write, b[n]))
}

/**
 * Refuses writes of a side if some that are not its own are unknown to the other, which has not written the field
 * since the histories parted and so must still have them all.
 */
function checkOlder<T>(id: SampleId, field: Field, writes: readonly Write<T>[], {own}: Side,
                       others: readonly Write<T>[]): void {
    // A lone write without its change is the side's own, as it has written the field.
    const older = writes.filter(({change}) => change !== null && !own.has(change))
    const isKnown = others.length === 1
        // The change of a lone write is not told, so only its value can be compared.
        ? older.length <= 1 && older.every(({value}) => isDeepStrictEqual(value, others[0].value))
        : older.every(write => others.some(other => isSameWrite(write, other)))
    if (!isKnown) {
        throw contradiction(id, field, 'one has older writes that the other lacks, but is not said to have replaced')
    }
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
        if (newestOfTheirs !== undefined) {
            checkOlder(id, field, b, theirs, a)
        }
        return b
    }
    if (newestOfTheirs === undefined) {
        checkOlder(id, field, a, ours, b)
        return a
    }
    const mine = byChange(a, newestOfOurs)
    const others = byChange(b, newestOfTheirs)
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
    checkNewest(ours, mine)
    checkNewest(theirs, others)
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
    return {...show(merged), holdings: mergeHoldings(ours, theirs)}
}
