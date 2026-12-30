import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {EVERYTHING} from "@/manager/holding/part"
import {DraftPlan, PlanInput} from "@/manager/planner"
import {NONE_SKIPPED} from "@/manager/skipped-files"
import {LibraryPath, SampleDelta, SampleId, SampleRecord} from "@/manager/types"

export const HEAD = 'a'.repeat(40)
export const CHANGE = 'b'.repeat(40)

export function uuid(n: number): SampleId {
    return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

export function hash(n: number): string {
    return n.toString(16).padStart(64, '0')
}

export function sample(n: number, path: LibraryPath, content = n, deleted = false): SampleRecord {
    return {id: uuid(n), path, content: {hash: hash(content), size: content}, deleted}
}

export function scanOf(parts: Partial<FolderScan> = {}): FolderScan {
    return {missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: [], ...parts}
}

/** An edit found in the folder at `path`, made from content number `base` of sample number `n`. */
export function edit(n: number, path: LibraryPath, base = n): {path: LibraryPath; base: {
    id: SampleId; hash: string; size: number; mtimeMs: number
}} {
    return {path, base: {id: uuid(n), hash: hash(base), size: base, mtimeMs: 1}}
}

export function inputOf(records: readonly SampleRecord[], scan: Partial<FolderScan> = {}): PlanInput {
    let next = 1000
    return {
        head: HEAD,
        records: new Map(records.map(record => [record.id, record])),
        machine: 'studio',
        part: EVERYTHING,
        scan: scanOf(scan),
        skipped: NONE_SKIPPED,
        newId: () => uuid(next++),
    }
}

/** A change as its deltas: each pair is what a sample was, and what it became. */
export function delta(before: SampleRecord | null, after: SampleRecord): SampleDelta {
    return {before, after}
}

/** The records once the deltas of a plan are in. */
export function applied(records: ReadonlyMap<SampleId, SampleRecord>, plan: DraftPlan): SampleRecord[] {
    const result = new Map(records)
    plan.deltas.forEach(({after}) => result.set(after.id, after))
    return [...result.values()]
}

export function thrown(action: () => unknown): {code: string; details: readonly string[]; message: string} {
    try {
        action()
    } catch (e) {
        if (e instanceof ManagerError) {
            return {code: e.code, details: e.details, message: e.message}
        }
        throw e
    }
    throw new Error('Nothing was thrown')
}
