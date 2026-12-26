import {ManagerError} from "@/manager/errors"
import {ChangeId, ChangeKind, ChangeMeta} from "@/manager/types"

export const CHANGE_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const KINDS: readonly ChangeKind[] = ['init', 'add', 'edit', 'move', 'delete', 'undo', 'redo', 'merge', 'resolve']

function isKind(value: unknown): value is ChangeKind {
    return KINDS.some(kind => kind === value)
}

function isChangeMeta(value: unknown): value is ChangeMeta {
    return typeof value === 'object' && value !== null
        && 'version' in value && value.version === 1
        && 'kind' in value && isKind(value.kind)
        && 'machine' in value && typeof value.machine === 'string'
        && 'summary' in value && typeof value.summary === 'string'
        && (!('target' in value) || (typeof value.target === 'string' && CHANGE_ID.test(value.target)))
        && (!('path' in value) || typeof value.path === 'string')
}

/** The metadata is the last line of the message; everything above it is only for people reading git. */
export function parseMeta(id: ChangeId, message: string): ChangeMeta {
    const line = message.replace(/\n+$/, '').split('\n').pop() ?? ''
    let value: unknown
    try {
        value = JSON.parse(line)
    } catch {
        value = undefined
    }
    if (!isChangeMeta(value)) {
        throw new ManagerError('BAD_RECORD', `Bad metadata in change ${id}`, [id])
    }
    return value
}

/** The time of a change, from the seconds that git tells. */
export function dateOf(id: ChangeId, seconds: string): Date {
    const date = new Date(/^\d+$/.test(seconds) ? Number(seconds) * 1000 : NaN)
    if (Number.isNaN(date.getTime())) {
        throw new ManagerError('BAD_RECORD', `Bad metadata in change ${id}: ${JSON.stringify(seconds)} is no date`, [id])
    }
    return date
}

export function commitMessage(meta: ChangeMeta): string {
    const {version, kind, machine, summary, target, path: folder} = meta
    // Absent optional fields are left out of the JSON.
    const line = JSON.stringify({version, kind, machine, summary, target, path: folder})
    if (!isChangeMeta(JSON.parse(line))) {
        throw new ManagerError('BAD_RECORD', `Bad change metadata: ${line}`, [line])
    }
    // Git cuts a message at NUL; the JSON line escapes it.
    return `${summary.replace(/\0/g, '')}\n\n${line}\n`
}
