import {ManagerError} from "@/manager/errors"
import {toLibraryPath} from "@/manager/paths"
import {SampleId, SampleRecord} from "@/manager/types"

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The name of a content: its SHA-256. */
export const CONTENT_HASH = /^[0-9a-f]{64}$/
const RECORD = /^sample-record 1\n\n\n\npath ([^\n]+)\n\n\n\ncontent ([0-9a-f]{64}) (0|[1-9][0-9]*)\n\n\n\nstate (live|deleted)\n$/

/**
 * The one text form of a record, which belongs to the format of the journal. The blank lines have no use: git merges no
 * text here, as merging works with the values of the fields. The id is the file name, not part of the text.
 */
export function serializeRecord(r: SampleRecord): string {
    return [
        'sample-record 1',
        `path ${r.path}`,
        `content ${r.content.hash} ${r.content.size}`,
        `state ${r.deleted ? 'deleted' : 'live'}`,
    ].join('\n\n\n\n') + '\n'
}

function badRecord(id: SampleId, reason: string): ManagerError {
    return new ManagerError('BAD_RECORD', `Bad record ${JSON.stringify(id)}: ${reason}`, [id])
}

/** True for a path that toLibraryPath accepts and leaves as it is. */
export function isRecordablePath(path: string): boolean {
    try {
        return toLibraryPath(path) === path
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'BAD_PATH') {
            return false
        }
        throw e
    }
}

/** Reads a record, refusing any text that serializeRecord would not write. */
export function parseRecord(id: SampleId, text: string): SampleRecord {
    if (!UUID.test(id)) {
        throw badRecord(id, 'the id is not a lower-case UUID')
    }
    const match = RECORD.exec(text)
    if (!match) {
        throw badRecord(id, 'the text is not a version 1 record')
    }
    const [, path, hash, digits, state] = match
    if (!isRecordablePath(path)) {
        throw badRecord(id, `the path ${JSON.stringify(path)} is not a library path`)
    }
    const size = Number(digits)
    if (!Number.isSafeInteger(size)) {
        throw badRecord(id, `the size ${digits} is too large`)
    }
    const record: SampleRecord = {id, path, content: {hash, size}, deleted: state === 'deleted'}
    if (serializeRecord(record) !== text) {
        throw badRecord(id, 'the text is not in the exact record form')
    }
    return record
}

/** Where a record lives in the journal. */
export function journalFile(id: SampleId): string {
    return `records/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`
}
