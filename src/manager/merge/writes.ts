import {ManagerError} from "@/manager/errors"
import {SampleWrites, Shown, Write} from "@/manager/merge/types"
import {SampleId} from "@/manager/types"

function lone<T>(value: T): readonly Write<T>[] {
    return [{value, change: null}]
}

/**
 * The writes that a library shows the result of. Copies that exist only while a conflict does are left out: they
 * are no samples of their own, and their content is among the writes of their source.
 */
export function readWrites({records, conflicts}: Shown): Map<SampleId, SampleWrites> {
    for (const [id, {copyOf}] of conflicts) {
        if (!records.has(id)) {
            throw new ManagerError('BAD_RECORD', `There is a conflict entry but no record for the sample ${id}`, [id])
        }
        if (copyOf !== undefined && !records.has(copyOf)) {
            throw new ManagerError('BAD_RECORD', `${id} is a copy of ${copyOf}, which has no record`, [id])
        }
    }
    const samples = new Map<SampleId, SampleWrites>()
    for (const [id, record] of records) {
        const entry = conflicts.get(id)
        if (entry?.copyOf !== undefined) {
            continue
        }
        samples.set(id, {
            path: entry?.path ?? lone(record.path),
            content: entry?.content ?? lone(record.content),
            state: entry?.state ?? lone(record.deleted ? 'deleted' : 'live'),
        })
    }
    return samples
}
