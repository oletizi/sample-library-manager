/** The files of the journal that a change alters, from what it says of samples and rules. */
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {ManagerError} from "@/manager/errors"
import {Rules} from "@/manager/holding/rules"
import {serializeRules} from "@/manager/holding/rules-file"
import {FileChange} from "@/manager/import-stream"
import {isMachineId} from "@/manager/journal/change-meta"
import {HOLDINGS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {ShownDelta} from "@/manager/merge/types"
import {journalFile, parseRecord, serializeRecord, UUID} from "@/manager/record"
import {ChangeId, SampleId} from "@/manager/types"

/** An ID becomes part of a file name. */
function requireId(id: SampleId): void {
    if (!UUID.test(id)) {
        throw new ManagerError('BAD_RECORD', `Not the ID of a sample: ${JSON.stringify(id)}`, [id])
    }
}

function requireMachine(id: string): void {
    if (!isMachineId(id)) {
        throw new ManagerError('BAD_RECORD', `Not the ID of a machine: ${JSON.stringify(id)}`, [id])
    }
}

const NO_RULES: ReadonlyMap<string, Rules | null> = new Map()

export function* changedFiles({records, conflicts, dropped = [], holdings = NO_RULES}: ShownDelta): Generator<FileChange> {
    const seen = new Set<SampleId>()
    const see = (id: SampleId) => {
        if (seen.has(id)) {
            throw new ManagerError('BAD_RECORD', `Two records have the id ${id}`, [id])
        }
        seen.add(id)
    }
    for (const record of records) {
        const text = serializeRecord(record)
        parseRecord(record.id, text)
        see(record.id)
        yield [journalFile(record.id), text]
    }
    for (const id of dropped) {
        requireId(id)
        see(id)
        yield [journalFile(id), null]
    }
    for (const [id, entry] of conflicts) {
        requireId(id)
        if (entry !== null && entry.id !== id) {
            throw new ManagerError('BAD_RECORD', `The conflict entry of ${entry.id} is given for ${id}`, [id])
        }
        yield [conflictFile(id), entry === null ? null : serializeConflict(entry)]
    }
    for (const [machine, rules] of holdings) {
        requireMachine(machine)
        const text = rules === null ? null : serializeRules(rules)
        if (text !== null) {
            HOLDINGS.parse(machine, text)
        }
        yield [HOLDINGS.fileOf(machine), text]
    }
}

/** Refuses to drop a record, or remove an entry or rules, where there are none, which git would pass over in silence. */
export async function requireThere(git: Git, head: ChangeId,
                                   {conflicts, dropped = [], holdings = NO_RULES}: ShownDelta): Promise<void> {
    const removed = [...conflicts].filter(([, entry]) => entry === null).map(([id]) => id)
    const machines = [...holdings].filter(([, rules]) => rules === null).map(([machine]) => machine)
    const gone = [...dropped, ...removed, ...machines]
    if (gone.length === 0) {
        return
    }
    dropped.forEach(requireId)
    removed.forEach(requireId)
    machines.forEach(requireMachine)
    const files = [...dropped.map(journalFile), ...removed.map(conflictFile), ...machines.map(HOLDINGS.fileOf)]
    const found = await git.run(['cat-file', '--batch-check'], files.map(file => `${head}:${file}\n`))
    const missing = found.toString().split('\n').findIndex(line => line.endsWith(' missing'))
    if (missing !== -1) {
        throw new ManagerError('BAD_RECORD', `There is no ${files[missing]} to remove`, [gone[missing]])
    }
}
