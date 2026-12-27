import {historyIn} from "@/manager/ancestry"
import {isDeltaUnder, lastSeen} from "@/manager/deltas"
import {ManagerError} from "@/manager/errors"
import {isUnder} from "@/manager/paths"
import {Change, ChangeId, LibraryPath, RecordDelta} from "@/manager/types"

/** Whether `reversal` takes back all that the undo did. */
function takesBack(reversal: Change, undo: Change): boolean {
    return (reversal.kind === 'undo' || reversal.kind === 'redo') && reversal.target === undo.id
        && (reversal.path === undefined || (undo.path !== undefined && isUnder(undo.path, reversal.path)))
}

/**
 * Whether these are undos of the whole change that machines made without knowing of one another's. Any of them will
 * do; if one did more than another, that one can be redone after it.
 */
function areAlike(undos: readonly Change[], changes: readonly Change[]): boolean {
    return undos.every(undo => {
        const known = historyIn(changes, undo.id)
        return undo.path === undefined && undos.every(other => other === undo || !known.has(other.id))
    })
}

/** The same undos, each before those that it was made after, and otherwise the lowest ID first. */
function latestFirst(undos: readonly Change[], changes: readonly Change[]): readonly Change[] {
    const histories = new Map(undos.map(({id}) => [id, historyIn(changes, id)]))
    const left = [...undos].sort((a, b) => a.id < b.id ? -1 : 1)
    const sorted: Change[] = []
    while (left.length > 0) {
        const next = left.findIndex(({id}) => !left.some(other => other.id !== id && histories.get(other.id)?.has(id)))
        sorted.push(...left.splice(next, 1))
    }
    return sorted
}

function notFound(change: ChangeId, undos: readonly Change[]): ManagerError {
    if (undos.length === 0) {
        return new ManagerError('NOT_FOUND', `Change ${change} was not undone, so there is nothing to redo`, [change])
    }
    return new ManagerError('NOT_FOUND', `Change ${change} was undone in parts. Redo one of these undos by its ID: `
        + undos.map(({id, path}) => path === undefined ? id : `${id} (${JSON.stringify(path)})`).join(', '),
        undos.map(({id}) => id))
}

/**
 * The undo that a redo reverses. That is the change named, if it is an undo. Otherwise it is the only undo of
 * the change that still stands or, with a path, the latest of them that covers it. If several machines undid the whole
 * change at once, it is the same one of those on every machine.
 *
 * `changes` are all changes, in any order.
 */
export async function findUndo(change: Change, path: LibraryPath | undefined, changes: readonly Change[],
    deltasOf: (id: ChangeId) => Promise<readonly RecordDelta[]>): Promise<Change> {
    if (change.kind === 'undo') {
        return change
    }
    const undos = latestFirst(changes.filter(({kind, target}) => kind === 'undo' && target === change.id), changes)
    const standing = undos.filter(undo => !changes.some(other => takesBack(other, undo)))
    // If all were redone, the latest: its own change may have been undone in another way since.
    const candidates = standing.length > 0 ? standing : undos.slice(0, 1)
    if (path === undefined) {
        if (candidates.length === 0 || (candidates.length > 1 && !areAlike(candidates, changes))) {
            throw notFound(change.id, candidates)
        }
        return candidates[0]
    }

    const idsAt = (deltas: readonly RecordDelta[]): string[] => deltas.filter(delta => isDeltaUnder(delta, path))
        .map(delta => lastSeen(delta).id)
    const wanted = candidates.length > 0 ? idsAt(await deltasOf(change.id)) : []
    for (const undo of candidates) {
        const undone = new Set(idsAt(await deltasOf(undo.id)))
        // A whole undo may have had to skip some samples; one by path must have been about all of these.
        if (undone.size > 0 && (undo.path === undefined || isUnder(path, undo.path) || wanted.every(id => undone.has(id)))) {
            return undo
        }
    }
    throw notFound(change.id, candidates)
}
