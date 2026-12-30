import {ManagerError} from "@/manager/errors"
import {Rules} from "@/manager/holding/rules"
import {LoggedChange} from "@/manager/journal/altered-files"
import {isMachineId, parseMeta} from "@/manager/journal/change-meta"
import {Entry, HOLDINGS, listFolders, machineOf, readEntry, readObjects} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {ChangeId} from "@/manager/types"

/** What a machine wrote last, and the change that did; `rules` is empty if it holds everything. */
export interface WrittenRules {
    readonly rules: Rules
    readonly writtenBy: ChangeId | null
}

/** The machine whose rules a change wrote, be they the same as before; null if it wrote none. */
function writerOf(id: ChangeId, message: string): string | null {
    const {kind, machine} = parseMeta(id, message)
    return kind === 'hold' || kind === 'release' ? machine : null
}

/**
 * Every change up to `head` that wrote rules, with the machine whose rules they are, in no order. The files do not tell:
 * rules can be written again as they were, so as not to follow the moves made since.
 */
export async function ruleWriters(git: Git, head: ChangeId): Promise<ReadonlyMap<ChangeId, string>> {
    // This only saves reading most of the other changes. A summary can have these words too, so the metadata decides.
    const out = await git.text(['log', '-z', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%B', '--fixed-strings',
        '--grep="kind":"hold"', '--grep="kind":"release"', head])
    const parts = out.split('\0')
    const writers = new Map<ChangeId, string>()
    for (let at = 0; at + 1 < parts.length; at += 2) {
        const machine = writerOf(parts[at], parts[at + 1])
        if (machine !== null) {
            writers.set(parts[at], machine)
        }
    }
    return writers
}

/** What a machine wrote last in the history of a change. */
export async function readWrittenRules(git: Git, machine: string, at: ChangeId): Promise<WrittenRules> {
    if (!isMachineId(machine)) {
        throw new ManagerError('BAD_RECORD', `Not the ID of a machine: ${JSON.stringify(machine)}`, [machine])
    }
    const writers = await ruleWriters(git, at)
    if (![...writers.values()].includes(machine)) {
        return {rules: [], writtenBy: null}
    }
    // The clocks may be wrong, so only the history tells which of them is the last. No two were made apart.
    const history = (await git.text(['rev-list', '--topo-order', at])).split('\n')
    const writtenBy = history.find(change => writers.get(change) === machine) ?? null
    const files = await listFolders(git, at, HOLDINGS.fileOf(machine))
    const [rules = []] = Array.from(await readObjects(git, files), ([entry, bytes]) => readEntry(HOLDINGS, entry, bytes))
    return {rules, writtenBy}
}

/** The rules that these changes wrote, which are given newest first: the newest of each machine, null if it removed them. */
export async function newestRules(git: Git, changes: readonly LoggedChange[]): Promise<ReadonlyMap<string, Rules | null>> {
    const newest = new Map<string, Entry>()
    for (const {id, message} of changes) {
        const machine = writerOf(id, message)
        if (machine !== null && !newest.has(machine)) {
            const file = HOLDINGS.fileOf(machine)
            // Looked up by its name, as a change that wrote the same again did not alter the file.
            newest.set(machine, {file, mode: '100644', oid: `${id}:${file}`})
        }
    }
    const texts = await readObjects(git, [...newest.values()])
    return new Map(Array.from(texts, ([entry, bytes]) =>
        [machineOf(entry.file), bytes === null ? null : readEntry(HOLDINGS, entry, bytes)]))
}
