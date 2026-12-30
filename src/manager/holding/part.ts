/** The one place that tells what belongs on a machine. */
import {FolderMove, followMoves} from "@/manager/holding/follow"
import {holderOf, Rules} from "@/manager/holding/rules"
import {Journal} from "@/manager/journal/git-journal"
import {liveOf} from "@/manager/sync/contents"
import {ChangeId, ChangeMeta, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

type Records = ReadonlyMap<SampleId, SampleRecord>

/** What belongs on one machine, as of one head. */
export interface Part {
    /** Followed through the moves since they were written. */
    readonly rules: Rules
    holds(path: LibraryPath): boolean
    /** The live samples that belong there. */
    of(records: Records): readonly SampleRecord[]
}

/** What the journal has to tell for that. */
export type RulesSource = Pick<Journal, 'writtenRules' | 'movesSince'>

export function partWith(rules: Rules): Part {
    const holds = holderOf(rules)
    return {rules, holds, of: records => liveOf(records).filter(({path}) => holds(path))}
}

/** The part of a machine that holds everything. */
export const EVERYTHING: Part = partWith([])

/**
 * The rules that a machine had written at one change, followed through the moves from then to `head` and through `more` moves
 * after those. `records` are those that the folders are then looked up in.
 */
export async function rulesFrom(journal: RulesSource, machine: string, at: ChangeId, head: ChangeId, records: Records,
    more: readonly FolderMove[] = []): Promise<Rules> {
    const {rules, writtenBy} = await journal.writtenRules(machine, at)
    if (rules.length === 0 || writtenBy === null) {
        return []
    }
    return followMoves(rules, [...await journal.movesSince(writtenBy, head), ...more], liveOf(records).map(({path}) => path))
}

/** What belongs on a machine at a change that is ours or was received. `records` are those of that change. */
export async function partOf(journal: RulesSource, machine: string, head: ChangeId, records: Records): Promise<Part> {
    return partWith(await rulesFrom(journal, machine, head, head, records))
}

/**
 * Whether the rules that count in a merge are those of the other history: if they were written after ours, or if neither was after the
 * other and theirs has the higher ID. Of its own rules a machine lacks what others have if it was put back from a backup.
 */
async function areTheirs(journal: Pick<Journal, 'writtenRules' | 'contains'>, machine: string, own: ChangeId, other: ChangeId): Promise<boolean> {
    const [{writtenBy: ours}, {writtenBy: theirs}] = [await journal.writtenRules(machine, own), await journal.writtenRules(machine, other)]
    if (ours === null || theirs === null || ours === theirs) {
        return ours === null && theirs !== null
    }
    return await journal.contains(theirs, ours) || (theirs > ours && !await journal.contains(ours, theirs))
}

/**
 * What will belong on a machine once two histories are merged into these records. The order of moves that knew nothing of each other
 * can come out differently in the merge itself, so this is only good for an estimate.
 */
export async function partOfMerged(journal: RulesSource & Pick<Journal, 'contains'>, machine: string, own: ChangeId, other: ChangeId,
    records: Records): Promise<Part> {
    if (await journal.contains(other, own)) {
        return partOf(journal, machine, other, records)
    }
    const [from, to] = await areTheirs(journal, machine, own, other) ? [other, own] : [own, other]
    return partWith(await rulesFrom(journal, machine, from, from, records, await journal.movesSince(from, to)))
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
    const {rules} = await journal.writtenRules(machine, head)
    return rules.length === 0 ? EVERYTHING : partWith(await rulesFrom(journal, machine, head, head, records, await moveOf(journal, meta)))
}

/** The records of what belongs there, for whoever asks for a sample by its ID. */
export const recordsHere = (part: Part, records: Records): Records => new Map(part.of(records).map(record => [record.id, record]))

/** The samples that belong there in only one of two cases. */
export const comingOrGoing = (before: Records, after: Records): readonly SampleId[] =>
    [...[...before.keys()].filter(id => !after.has(id)), ...[...after.keys()].filter(id => !before.has(id))]
