import {ManagerError} from "@/manager/errors"
import {FolderMove} from "@/manager/holding/follow"
import {isRecordablePath} from "@/manager/record"
import {ChangeId, ChangeKind, ChangeMeta, Conflict} from "@/manager/types"

export const CHANGE_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/** It becomes part of a ref, and so of a file name, also where letter case does not count. */
const MACHINE = /^[0-9a-z][0-9a-z-]{0,63}$/

export function isMachineId(value: unknown): boolean {
    return typeof value === 'string' && MACHINE.test(value)
}

function isPath(value: unknown): boolean {
    return typeof value === 'string' && isRecordablePath(value)
}

function arePaths(value: unknown): boolean {
    return Array.isArray(value) && value.length > 0 && value.every(isPath)
}

/** What each kind of conflict has beside its kind: exactly this. */
const CONFLICTS: Record<Conflict['kind'], Readonly<Record<string, (value: unknown) => boolean>>> = {
    'edited-twice': {path: isPath, copies: arePaths},
    'moved-twice': {path: isPath, others: arePaths},
    'name-taken': {path: isPath, wanted: isPath, holder: isPath},
    'same-sample': {path: isPath},
    'edited-and-deleted': {path: isPath},
}

function isConflictKind(value: unknown): value is Conflict['kind'] {
    return typeof value === 'string' && Object.hasOwn(CONFLICTS, value)
}

function isConflict(value: unknown): value is Conflict {
    if (typeof value !== 'object' || value === null || !('kind' in value) || !isConflictKind(value.kind)) {
        return false
    }
    const checks = CONFLICTS[value.kind]
    const {kind, ...fields} = value
    return Object.keys(fields).length === Object.keys(checks).length
        && Object.entries(fields).every(([name, field]) => Object.hasOwn(checks, name) && checks[name](field))
}

function isMove(value: unknown): value is FolderMove {
    return typeof value === 'object' && value !== null && Object.keys(value).length === 2
        && 'from' in value && isPath(value.from) && 'to' in value && isPath(value.to)
}

type Checks = Readonly<Record<string, (value: unknown) => boolean>>

const EVERY: Checks = {
    version: value => value === 1, kind: isKind, machine: isMachineId, summary: value => typeof value === 'string',
}
const isTarget = (value: unknown): boolean => typeof value === 'string' && CHANGE_ID.test(value)
const REVERSAL = {needs: {target: isTarget}, may: {path: isPath}}

/** What each kind of change says beside that: exactly what it needs, and at most what it may. */
const KINDS: Record<ChangeKind, {readonly needs: Checks; readonly may: Checks}> = {
    init: {needs: {}, may: {}},
    add: {needs: {}, may: {}},
    edit: {needs: {}, may: {}},
    move: {needs: {moved: isMove}, may: {}},
    delete: {needs: {}, may: {}},
    undo: REVERSAL,
    redo: REVERSAL,
    merge: {needs: {from: isMachineId}, may: {}},
    // It cannot be undone, so it must tell what it settled.
    resolve: {
        needs: {settled: value => Array.isArray(value) && value.length > 0 && value.every(isConflict)}, may: {path: isPath},
    },
    hold: {needs: {}, may: {}},
    release: {needs: {}, may: {}},
}

function isKind(value: unknown): value is ChangeKind {
    return typeof value === 'string' && Object.hasOwn(KINDS, value)
}

function isChangeMeta(value: unknown): value is ChangeMeta {
    if (typeof value !== 'object' || value === null || !('kind' in value) || !isKind(value.kind)) {
        return false
    }
    const {needs, may} = KINDS[value.kind]
    const checks: Checks = {...EVERY, ...needs, ...may}
    return Object.keys({...EVERY, ...needs}).every(name => Object.hasOwn(value, name))
        && Object.entries(value).every(([name, field]) => Object.hasOwn(checks, name) && checks[name](field))
}

/** With its fields in the order in which they are written. */
function ordered(conflict: Conflict): Conflict {
    const {kind, path} = conflict
    switch (kind) {
        case 'edited-twice':
            return {kind, path, copies: conflict.copies}
        case 'moved-twice':
            return {kind, path, others: conflict.others}
        case 'name-taken':
            return {kind, path, wanted: conflict.wanted, holder: conflict.holder}
        case 'same-sample':
        case 'edited-and-deleted':
            return {kind, path}
    }
}

/** The one text of the metadata. Fields that a change does not have are left out. */
function serializeMeta({version, kind, machine, summary, from, target, path, settled, moved}: ChangeMeta): string {
    return JSON.stringify({
        version, kind, machine, summary, from, target, path, settled: settled?.map(ordered),
        moved: moved && {from: moved.from, to: moved.to},
    })
}

/**
 * The metadata is the last line of the message; everything above it is only for people reading git. Refuses any text that
 * commitMessage would not write.
 */
export function parseMeta(id: ChangeId, message: string): ChangeMeta {
    const line = message.replace(/\n+$/, '').split('\n').pop() ?? ''
    let value: unknown
    try {
        value = JSON.parse(line)
    } catch {
        value = undefined
    }
    if (!isChangeMeta(value) || serializeMeta(value) !== line) {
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
    const given = Object.fromEntries(Object.entries(meta).filter(([, value]) => value !== undefined))
    if (!isChangeMeta(given)) {
        throw new ManagerError('BAD_RECORD', `Bad change metadata: ${JSON.stringify(given)}`, [JSON.stringify(given)])
    }
    // Git cuts a message at NUL; the JSON line escapes it.
    return `${meta.summary.replace(/\0/g, '')}\n\n${serializeMeta(given)}\n`
}
