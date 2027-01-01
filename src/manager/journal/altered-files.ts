import {ManagerError} from "@/manager/errors"
import {CHANGE_ID} from "@/manager/journal/change-meta"
import {Entry} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {ChangeId} from "@/manager/types"

/** What a change did to one file; null where there was none, or is none any more. */
export interface AlteredFile {
    readonly before: Entry | null
    readonly after: Entry | null
}

export interface LoggedChange {
    readonly id: ChangeId
    readonly parents: readonly ChangeId[]
    /** When it was made, as git tells it. */
    readonly seconds: string
    readonly message: string
    /** By name. A merge is compared with its first parent. */
    readonly files: ReadonlyMap<string, AlteredFile>
    /** With '-t', the folders that it added or altered something in. Git lists an empty one only here. */
    readonly folders: readonly string[]
}

/** How git tells of one altered file with '--raw': modes and objects before and after. Its name comes next. */
export const ALTERED = /^\n?:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/
const NO_FILE = '000000'
const FOLDER = '040000'

/** A file that is not the same in a merge as in its second parent. */
export interface DifferingFile {
    readonly merge: LoggedChange
    /** The file in the merge, which is of no use if it is missing there. */
    readonly entry: Entry
}

/** The files in one folder that differ between a merge and its second parent, all or in a way that git's filter names. */
export async function differingFromSecond(git: Git, merges: readonly LoggedChange[], folder: string,
                                          filter?: string): Promise<readonly DifferingFile[]> {
    if (merges.length === 0) {
        return []
    }
    const byId = new Map(merges.map(merge => [merge.id, merge]))
    const out = await git.run(['diff-tree', '--stdin', '-r', '-z', '--raw', '--no-abbrev', '--no-renames',
        ...filter === undefined ? [] : [`--diff-filter=${filter}`], '--', folder],
        merges.map(({id, parents}) => `${id} ${parents[1]}\n`))
    const parts = out.toString().split('\0').filter(text => text !== '')
    const found: DifferingFile[] = []
    let id: ChangeId = ''
    for (let at = 0; at < parts.length; at++) {
        const altered = ALTERED.exec(parts[at])
        if (altered === null) {
            id = parts[at]
            continue
        }
        const merge = byId.get(id)
        if (merge === undefined) {
            throw new ManagerError('BAD_RECORD', `Cannot read what git tells of the merges: ${JSON.stringify(id)}`, [id])
        }
        found.push({merge, entry: {file: parts[++at], mode: altered[2], oid: altered[4]}})
    }
    return found
}

/** Changes, each with those it was made from. */
export type Parents = ReadonlyMap<ChangeId, readonly ChangeId[]>

/** Every change that these lead to. Only a walk of the whole history is sure to be right: see changesSince. */
export async function historyOf(git: Git, ...heads: readonly string[]): Promise<Parents> {
    const lines = (await git.text(['rev-list', '--parents', ...heads])).split('\n').filter(line => line !== '')
    return new Map(lines.map(line => {
        const [id, ...parents] = line.split(' ')
        return [id, parents]
    }))
}

/** The changes that changesSince gives, without the files: to have git list those takes long if whole folders were moved. */
export async function messagesSince(git: Git, known: readonly string[], head: ChangeId):
    Promise<readonly Pick<LoggedChange, 'id' | 'parents' | 'message'>[]> {
    const old: Parents = known.length === 0 ? new Map() : await historyOf(git, ...known)
    const out = await git.text(['log', '-z', '--topo-order', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%P%x00%B',
        head, '--not', ...known])
    const parts = out.split('\0')
    const found: Pick<LoggedChange, 'id' | 'parents' | 'message'>[] = []
    for (let at = 0; at + 2 < parts.length; at += 3) {
        const [id, parents, message] = parts.slice(at, at + 3)
        if (!CHANGE_ID.test(id)) {
            throw new ManagerError('BAD_RECORD', `Cannot read what git tells of the history: ${JSON.stringify(id)}`, [id])
        }
        if (!old.has(id)) {
            found.push({id, parents: parents === '' ? [] : parents.split(' '), message})
        }
    }
    return found
}

/**
 * The changes that `head` leads to and `known` does not, with the files that each altered. A change always comes
 * before those it was made after, whatever the clocks of the machines said. Git is given no path, or it would leave
 * out sides of merges.
 */
export async function changesSince(git: Git, known: readonly string[], head: ChangeId,
                                   options: readonly ('--no-merges' | '-t')[] = []): Promise<readonly LoggedChange[]> {
    // Where clocks were wrong, git stops too early when it looks for what to leave out, and lists changes that
    // `known` does lead to. Taken for new, those would make a merge lose writes.
    const old: Parents = known.length === 0 ? new Map() : await historyOf(git, ...known)
    const out = await git.text(['log', '--raw', '--root', '--no-renames', '--no-abbrev', '-z', '--topo-order',
        '--diff-merges=first-parent', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%P%x00%ct%x00%B',
        ...options, head, '--not', ...known])
    const parts = out.split('\0')
    const found: LoggedChange[] = []
    let at = 0
    while (at + 1 < parts.length) {
        const [id, parents, seconds, message] = parts.slice(at, at + 4)
        if (!CHANGE_ID.test(id)) {
            throw new ManagerError('BAD_RECORD', `Cannot read what git tells of the history: ${JSON.stringify(id)}`, [id])
        }
        at += 4
        const files = new Map<string, AlteredFile>()
        const folders: string[] = []
        for (let match = ALTERED.exec(parts[at]); match !== null; match = ALTERED.exec(parts[at])) {
            const [, oldMode, mode, oldOid, oid] = match
            const file = parts[at + 1]
            at += 2
            if (mode === FOLDER) {
                folders.push(file)
            } else if (oldMode !== FOLDER) {
                files.set(file, {
                    before: oldMode === NO_FILE ? null : {file, mode: oldMode, oid: oldOid},
                    after: mode === NO_FILE ? null : {file, mode, oid},
                })
            }
        }
        if (old.has(id)) {
            continue
        }
        found.push({id, parents: parents === '' ? [] : parents.split(' '), seconds, message, files, folders})
    }
    return found
}
