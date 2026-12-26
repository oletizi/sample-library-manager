import {findUndo} from "@/manager/redo-target"
import {Change, RecordDelta} from "@/manager/types"

const change = (id: string, about: Partial<Change>, ...parents: string[]): Change =>
    ({version: 1, kind: 'edit', machine: 'm', machineName: 'm', summary: '', id, at: new Date(0), parents, ...about})

const target = change('a', {})
const undoOf = (id: string, ...parents: string[]): Change => change(id, {kind: 'undo', target: 'a'}, ...parents)
const redoOf = (id: string, undo: string, ...parents: string[]): Change =>
    change(id, {kind: 'redo', target: undo}, ...parents)

const record = {
    version: 1 as const, id: 's', path: 'Kit/a.wav', content: {hash: 'h', size: 1},
    origin: {kind: 'imported' as const}, deleted: false,
}
const deltasOf = async (): Promise<readonly RecordDelta[]> => [{before: null, after: record}]

/** The undo that is found in both orders of the list, without a path and with one. */
async function found(changes: readonly Change[]): Promise<readonly string[]> {
    const ids = new Set<string>()
    for (const list of [changes, [...changes].reverse()]) {
        for (const path of [undefined, 'Kit']) {
            ids.add((await findUndo(target, path, list, deltasOf)).id)
        }
    }
    return [...ids]
}

test('if all undos were redone, the latest by ancestry is meant, whatever the order of the list', async () => {
    // The first undo has the lowest ID.
    expect(await found([
        target, undoOf('b', 'a'), redoOf('c', 'b', 'b'), undoOf('e', 'c'), redoOf('f', 'e', 'e'),
    ])).toEqual(['e'])
})

test('if machines made them at once, it is the one with the lowest ID', async () => {
    expect(await found([
        target, undoOf('d', 'a'), redoOf('g', 'd', 'd'), undoOf('b', 'a'), redoOf('h', 'b', 'b'), change('m', {kind: 'merge'}, 'g', 'h'),
    ])).toEqual(['b'])
})

test('so it is among those that still stand', async () => {
    expect(await found([target, undoOf('d', 'a'), undoOf('b', 'a'), change('m', {kind: 'merge'}, 'd', 'b')])).toEqual(['b'])
})
