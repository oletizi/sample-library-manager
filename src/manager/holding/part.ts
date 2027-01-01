/** The one place that tells what belongs on a machine. */
import {FolderMove, followMoves} from "@/manager/holding/follow"
import {heldByAny, holderOf, Rules, sameRules} from "@/manager/holding/rules"
import {Journal} from "@/manager/journal/git-journal"
import {WrittenRules} from "@/manager/journal/written-rules"
import {liveOf} from "@/manager/sync/contents"
import {ChangeId, ChangeMeta, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

type Records = ReadonlyMap<SampleId, SampleRecord>

/** What belongs on one machine, as of one head. */
export interface Part {
    /** Followed through the moves since they were written. */
    readonly rules: Rules
    /**
     * Whether rules stand side by side that do not hold the same. The machine wrote each without knowing of the others, as one can that
     * was put back from a backup. What any of them holds is held, until the next `hold` or `release` there.
     */
    readonly isUnsettled: boolean
    holds(path: LibraryPath): boolean
    /** The live samples that belong there. */
    of(records: Records): readonly SampleRecord[]
}

/** What the journal has to tell for that. */
export type RulesSource = Pick<Journal, 'writtenRules' | 'movesSince'>

export function partWith(rules: Rules, isUnsettled = false): Part {
    const holds = holderOf(rules)
    return {rules, isUnsettled, holds, of: records => liveOf(records).filter(({path}) => holds(path))}
}

/** The part of a machine that holds everything. */
export const EVERYTHING: Part = partWith([])

/** Rules as they were written, and the moves since. */
interface Followable {
    readonly rules: Rules
    readonly moves: () => Promise<readonly FolderMove[]>
}

/** What rules that stand side by side come to. They are followed first, each by itself, as each has seen other moves. */
async function partBy(written: readonly Followable[], records: Records): Promise<Part> {
    if (written.every(({rules}) => rules.length === 0)) {
        return EVERYTHING
    }
    const live = liveOf(records).map(({path}) => path)
    const followed: Rules[] = []
    for (const {rules, moves} of written) {
        followed.push(followMoves(rules, await moves(), live))
    }
    return partWith(heldByAny(followed), followed.some(rules => !sameRules(rules, followed[0])))
}

/**
 * What belongs on a machine by the rules that it had written at one change, followed through the moves from then to `head` and through
 * `more` moves after those. `records` are those that the folders are then looked up in.
 */
export async function partFrom(journal: RulesSource, machine: string, at: ChangeId, head: ChangeId, records: Records,
    more: readonly FolderMove[] = []): Promise<Part> {
    return partBy((await journal.writtenRules(machine, at)).map(({rules, writtenBy}) =>
        ({rules, moves: async () => [...await journal.movesSince(writtenBy, head), ...more]})), records)
}

/** What belongs on a machine at a change that is ours or was received. `records` are those of that change. */
export const partOf = (journal: RulesSource, machine: string, head: ChangeId, records: Records): Promise<Part> =>
    partFrom(journal, machine, head, head, records)

/** What is told of rules that stand side by side; null if none do. An archive holds everything, whatever its rules say. */
export const unsettledRules = ({rules, isUnsettled}: Part, isArchive: boolean): Rules | null => isUnsettled && !isArchive ? rules : null

/** Whether a machine holds everything whatever was moved, which takes no look at the samples. */
export const holdsEverything = async (journal: Pick<Journal, 'writtenRules'>, machine: string, at: ChangeId): Promise<boolean> =>
    (await journal.writtenRules(machine, at)).every(({rules}) => rules.length === 0)

/**
 * What will belong on a machine once two histories are merged into these records. The order of moves that knew nothing of each other
 * can come out differently in the merge itself, so this is only good for an estimate.
 */
export async function partOfMerged(journal: RulesSource & Pick<Journal, 'contains'>, machine: string, own: ChangeId, other: ChangeId,
    records: Records): Promise<Part> {
    if (await journal.contains(other, own)) {
        return partOf(journal, machine, other, records)
    }
    const [ours, theirs] = [await journal.writtenRules(machine, own), await journal.writtenRules(machine, other)]
    const isIn = (writes: readonly WrittenRules[], {writtenBy}: WrittenRules): boolean => writes.some(write => write.writtenBy === writtenBy)

    /** Those of one side that the other has not replaced, and how they are followed: first there, and then through what the other has moved. */
    async function left(writes: readonly WrittenRules[], head: ChangeId, others: readonly WrittenRules[], otherHead: ChangeId): Promise<readonly Followable[]> {
        const found: Followable[] = []
        for (const write of writes) {
            if (isIn(others, write) || !await journal.contains(otherHead, write.writtenBy)) {
                const {rules, writtenBy} = write
                found.push({rules, moves: async () => [...await journal.movesSince(writtenBy, head), ...await journal.movesSince(head, otherHead)]})
            }
        }
        return found
    }
    return partBy([...await left(ours, own, theirs, other), ...await left(theirs.filter(write => !isIn(ours, write)), other, ours, own)], records)
}

/** The folder that a change moves which is still to be made: it is moved back by the undo or redo of what moved it. */
async function moveOf(journal: Pick<Journal, 'changes' | 'movesSince'>, {moved, target, path}: ChangeMeta): Promise<readonly FolderMove[]> {
    if (moved !== undefined) {
        return [moved]
    }
    const parent = target === undefined || path !== undefined ? undefined
        : (await journal.changes()).find(({id}) => id === target)?.parents[0]
    return target === undefined || parent === undefined ? []
        : (await journal.movesSince(parent, target)).map(({from, to}) => ({from: to, to: from}))
}

/** What will belong on a machine once the change with this metadata is made after `head`, which leaves these records. */
export async function partOnce(journal: RulesSource & Pick<Journal, 'changes'>, machine: string, head: ChangeId, meta: ChangeMeta,
    records: Records): Promise<Part> {
    return await holdsEverything(journal, machine, head) ? EVERYTHING : partFrom(journal, machine, head, head, records, await moveOf(journal, meta))
}

/** The records of what belongs there, for whoever asks for a sample by its ID. */
export const recordsHere = (part: Part, records: Records): Records => new Map(part.of(records).map(record => [record.id, record]))

/** The samples that belong there in only one of two cases. */
export const comingOrGoing = (before: Records, after: Records): readonly SampleId[] =>
    [...[...before.keys()].filter(id => !after.has(id)), ...[...after.keys()].filter(id => !before.has(id))]
