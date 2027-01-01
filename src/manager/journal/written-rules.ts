import {ManagerError} from "@/manager/errors"
import {Rules} from "@/manager/holding/rules"
import {historyOf, Parents} from "@/manager/journal/altered-files"
import {isMachineId, parseMeta} from "@/manager/journal/change-meta"
import {HOLDINGS, machineOf, readEntry, readObjects} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {ancestryOf, oldestFirst} from "@/manager/journal/order"
import {RulesWrite} from "@/manager/merge/types"
import {ChangeId} from "@/manager/types"

/** What a machine wrote, and the change that did; `rules` is empty if it holds everything since. */
export interface WrittenRules {
    readonly rules: Rules
    readonly writtenBy: ChangeId
}

/**
 * For each machine, the changes that wrote its rules and that no other of them came after. The one with the highest ID
 * is first, and its text is in the file of that machine. There are several only if a machine wrote rules without knowing of
 * others that it had written, as one can that was put back from a backup. Then all of them count (holding/part.ts).
 */
export type LastWrites = ReadonlyMap<string, readonly ChangeId[]>

const NO_WRITES: LastWrites = new Map()

/**
 * Every change up to `head` that wrote rules, with the machine whose rules they are, in no order. The files do not tell:
 * rules can be written again as they were, so as not to follow the moves made since.
 */
async function ruleWriters(git: Git, head: ChangeId): Promise<ReadonlyMap<ChangeId, string>> {
    // This only saves reading most of the other changes. A summary can have these words too, so the metadata decides.
    const out = await git.text(['log', '-z', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%B', '--fixed-strings',
        '--grep="kind":"hold"', '--grep="kind":"release"', head])
    const parts = out.split('\0')
    const writers = new Map<ChangeId, string>()
    for (let at = 0; at + 1 < parts.length; at += 2) {
        const {kind, machine} = parseMeta(parts[at], parts[at + 1])
        if (kind === 'hold' || kind === 'release') {
            writers.set(parts[at], machine)
        }
    }
    return writers
}

/** The last writes at every change of a history. */
function lastWritesIn(history: Parents, writers: ReadonlyMap<ChangeId, string>): ReadonlyMap<ChangeId, LastWrites> {
    const isAfter = ancestryOf(history)

    function joined(ours: LastWrites, theirs: LastWrites): LastWrites {
        if (ours === theirs) {
            return ours
        }
        const both = new Map(ours)
        for (const [machine, others] of theirs) {
            const all = [...new Set([...ours.get(machine) ?? [], ...others])]
            both.set(machine, all.filter(write => !all.some(other => isAfter(other, write))).sort().reverse())
        }
        return both
    }

    const found = new Map<ChangeId, LastWrites>()
    for (const id of oldestFirst(history)) {
        const before = (history.get(id) ?? []).map(parent => found.get(parent) ?? NO_WRITES)
        const last = before.length === 0 ? NO_WRITES : before.reduce(joined)
        const machine = writers.get(id)
        found.set(id, machine === undefined ? last : new Map([...last, [machine, [id]]]))
    }
    return found
}

/** The last writes at every change that `head` leads to. One without any may be left out. `history` has them all. */
export async function lastWritesUpTo(git: Git, head: ChangeId, history: Parents): Promise<ReadonlyMap<ChangeId, LastWrites>> {
    const writers = await ruleWriters(git, head)
    return writers.size === 0 ? new Map() : lastWritesIn(history, writers)
}

async function lastWritesAt(git: Git, head: ChangeId): Promise<LastWrites> {
    const writers = await ruleWriters(git, head)
    // The whole history is only read if there are any: most libraries have none, and every command asks.
    return writers.size === 0 ? NO_WRITES : lastWritesIn(await historyOf(git, head), writers).get(head) ?? NO_WRITES
}

/** What each of these changes left as the rules of its machine, in the same order. */
async function readWrites(git: Git, lastWrites: Iterable<readonly [string, readonly ChangeId[]]>): Promise<ReadonlyMap<string, readonly RulesWrite[]>> {
    const wanted = [...lastWrites].flatMap(([machine, writes]) => {
        const file = HOLDINGS.fileOf(machine)
        // Looked up by its name, as a change that wrote the same again did not alter the file.
        return writes.map(change => ({change, file, mode: '100644', oid: `${change}:${file}`}))
    })
    const found = new Map<string, RulesWrite[]>()
    for (const [entry, bytes] of wanted.length === 0 ? [] : await readObjects(git, wanted)) {
        const machine = machineOf(entry.file)
        const writes = found.get(machine) ?? []
        found.set(machine, writes)
        writes.push({change: entry.change, rules: bytes === null ? null : readEntry(HOLDINGS, entry, bytes)})
    }
    return found
}

/** The last writes of one machine in the history of a change, with the rules that each left. Empty if it never wrote any. */
export async function readWrittenRules(git: Git, machine: string, at: ChangeId): Promise<readonly WrittenRules[]> {
    if (!isMachineId(machine)) {
        throw new ManagerError('BAD_RECORD', `Not the ID of a machine: ${JSON.stringify(machine)}`, [machine])
    }
    const writes = (await lastWritesAt(git, at)).get(machine) ?? []
    return ((await readWrites(git, [[machine, writes]])).get(machine) ?? []).map(({change, rules}) => ({rules: rules ?? [], writtenBy: change}))
}

/** The last writes of every machine at a change, with the rules that each left. */
export const readLastWrites = async (git: Git, at: ChangeId): Promise<ReadonlyMap<string, readonly RulesWrite[]>> =>
    readWrites(git, await lastWritesAt(git, at))
