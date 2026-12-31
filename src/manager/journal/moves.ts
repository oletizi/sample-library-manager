import {ManagerError} from "@/manager/errors"
import {FolderMove} from "@/manager/holding/follow"
import {messagesSince} from "@/manager/journal/altered-files"
import {parseMeta} from "@/manager/journal/change-meta"
import {Git} from "@/manager/journal/git"
import {oldestFirst} from "@/manager/journal/order"
import {ChangeId, ChangeMeta} from "@/manager/types"

/** The messages of all changes that `head` leads to. */
const messagesUpTo = async (git: Git, head: ChangeId): Promise<ReadonlyMap<ChangeId, string>> =>
    new Map((await messagesSince(git, [], head)).map(({id, message}) => [id, message]))

/**
 * Which folders were moved by the changes that `head` leads to and `known` does not, each after those that it was made
 * after. Of moves that knew nothing of each other the order is the same on every machine, and stays so when more history
 * arrives. An undo or redo moves back what the change that it acts on moved; one of a part moves no folder.
 */
export async function movesSince(git: Git, known: ChangeId, head: ChangeId): Promise<readonly FolderMove[]> {
    const changes = await messagesSince(git, [known], head)
    const messages = new Map(changes.map(({id, message}) => [id, message]))
    let all: ReadonlyMap<ChangeId, string> | undefined

    /** What a change says of itself. One that `named` acts on can be older than `known`. */
    async function metaOf(id: ChangeId, named: ChangeId): Promise<ChangeMeta> {
        const message = messages.get(id) ?? (all ??= await messagesUpTo(git, head)).get(id)
        if (message === undefined) {
            throw new ManagerError('BAD_RECORD', `The change ${named} acts on ${id}, which its history does not have`, [named, id])
        }
        return parseMeta(id, message)
    }

    async function moveOf(change: ChangeId): Promise<FolderMove | null> {
        let id = change
        let meta = await metaOf(id, id)
        let isBack = false
        // Only an undo or redo has a target, and that can be an undo or redo itself.
        while (meta.target !== undefined) {
            if (meta.path !== undefined) {
                return null
            }
            const {target} = meta
            meta = await metaOf(target, id)
            id = target
            isBack = !isBack
        }
        const {moved = null} = meta
        return moved !== null && isBack ? {from: moved.to, to: moved.from} : moved
    }

    const moves: FolderMove[] = []
    for (const change of oldestFirst(new Map(changes.map(({id, parents}) => [id, parents])))) {
        const move = await moveOf(change)
        if (move !== null) {
            moves.push(move)
        }
    }
    return moves
}
