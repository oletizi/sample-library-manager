import {readFile} from "node:fs/promises"
import {ManagerError} from "@/manager/errors"
import {errorCode, replaceFile} from "@/manager/files"
import {isRecordablePath, UUID} from "@/manager/record"
import {ChangeId, ContentHash, LibraryPath, SampleId} from "@/manager/types"

export interface FolderEntry {
    readonly id: SampleId
    readonly hash: ContentHash
    readonly size: number
    readonly mtimeMs: number
    /**
     * Only on an edited file: that it is an edit of this sample was told by its place alone, after the state was lost.
     * It can as well be another sample's edit, or a file of the owner's own.
     */
    readonly uncertain?: true
}

/** A modification time no file can have. */
const NEVER = Number.MIN_SAFE_INTEGER

/**
 * The entry for a file that is known to hold an unrecorded edit of what the entry describes. The hash and
 * size stay those of the version the edit started from. The time matches no file, so that every scan reads
 * the file, even an edit that kept the size and time. If it was uncertain whose edit it is, it still is.
 */
export function markEdited({id, hash, size, uncertain}: FolderEntry): FolderEntry {
    return {id, hash, size, mtimeMs: NEVER, ...uncertain ? {uncertain} : {}}
}

/** markEdited for a file that nothing but its place connects with the sample. */
export function markUncertain(base: FolderEntry): FolderEntry {
    return markEdited({...base, uncertain: true})
}

/** The entry for a file that holds just the version that the entry describes, so that nothing is uncertain about it. */
export function asFound({id, hash}: FolderEntry, {size, mtimeMs}: Pick<FolderEntry, 'size' | 'mtimeMs'>): FolderEntry {
    return {id, hash, size, mtimeMs}
}

/** Whether the entry comes from markEdited. */
export function isEdited(entry: FolderEntry): boolean {
    return entry.mtimeMs === NEVER
}

/** What the tool last wrote to the sample folder. A file that differs is an unrecorded edit. */
export interface FolderState {
    readonly applied: ChangeId | null
    /** The head of the journal that a rebuilt state was worked out from, while it applies no change. */
    readonly basedOn?: ChangeId
    readonly entries: ReadonlyMap<LibraryPath, FolderEntry>
}

interface Header {
    readonly version: 1
    readonly applied: ChangeId | null
    readonly basedOn?: ChangeId
}

/** An entry as it is written down, with its path. */
export interface StateLine extends FolderEntry {
    readonly path: LibraryPath
}

const HASH = /^[0-9a-f]{64}$/
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/
const END = 'end'
const LINES_PER_WRITE = 5000

function isHeader(value: unknown): value is Header {
    return typeof value === 'object' && value !== null
        && Object.keys(value).every(key => ['version', 'applied', 'basedOn'].includes(key))
        && 'version' in value && value.version === 1
        && 'applied' in value
        && (value.applied === null || (typeof value.applied === 'string' && COMMIT.test(value.applied)))
        && (!('basedOn' in value) || (value.applied === null && typeof value.basedOn === 'string'
            && COMMIT.test(value.basedOn)))
}

export function isStateLine(value: unknown): value is StateLine {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === ('uncertain' in value ? 6 : 5)
        && 'path' in value && typeof value.path === 'string' && isRecordablePath(value.path)
        && 'id' in value && typeof value.id === 'string' && UUID.test(value.id)
        && 'hash' in value && typeof value.hash === 'string' && HASH.test(value.hash)
        && 'size' in value && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0
        && 'mtimeMs' in value && typeof value.mtimeMs === 'number' && Number.isFinite(value.mtimeMs)
        && (!('uncertain' in value) || (value.uncertain === true && value.mtimeMs === NEVER))
}

function badState(file: string, line: number, reason: string): ManagerError {
    return new ManagerError('BAD_RECORD', `Bad folder state, ${file} line ${line}: ${reason}`, [file])
}

/** Splits at line feeds only, refusing bytes that are not UTF-8 instead of replacing them. */
function decodeLines(file: string, bytes: Buffer): string[] {
    const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
    const lines: string[] = []
    let start = 0
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        try {
            lines.push(decoder.decode(bytes.subarray(start, end)))
        } catch {
            throw badState(file, lines.length + 1, 'the text is not UTF-8')
        }
        start = end + 1
    }
    if (start !== bytes.length) {
        throw badState(file, lines.length + 1, 'the line is cut short')
    }
    return lines
}

function parse(file: string, line: number, text: string): unknown {
    try {
        return JSON.parse(text)
    } catch {
        throw badState(file, line, 'not JSON')
    }
}

/** Null when there is no state file. */
export async function loadState(file: string): Promise<FolderState | null> {
    let bytes: Buffer
    try {
        bytes = await readFile(file)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return null
        }
        throw e
    }
    const lines = decodeLines(file, bytes)
    if (lines.length === 0) {
        throw badState(file, 1, 'there is no header')
    }
    const header = parse(file, 1, lines[0])
    if (!isHeader(header)) {
        throw badState(file, 1, 'not a version 1 header')
    }
    const entries = new Map<LibraryPath, FolderEntry>()
    const end = lines.indexOf(END, 1)
    if (end === -1) {
        throw badState(file, lines.length + 1, 'the end line is missing')
    }
    if (end !== lines.length - 1) {
        throw badState(file, end + 2, 'there is text after the end line')
    }
    for (let index = 1; index < end; index++) {
        const value = parse(file, index + 1, lines[index])
        if (!isStateLine(value)) {
            throw badState(file, index + 1, 'not an entry')
        }
        const {path, ...entry} = value
        if (entries.has(path)) {
            throw badState(file, index + 1, `the path ${JSON.stringify(path)} is listed twice`)
        }
        entries.set(path, entry)
    }
    const {applied, basedOn} = header
    return {applied, entries, ...basedOn === undefined ? {} : {basedOn}}
}

/** The file's text in pieces of many lines; throws rather than write what loadState would refuse. */
function* serialize(file: string, state: FolderState): Generator<string> {
    const {applied, basedOn} = state
    const header = {version: 1, applied, ...basedOn === undefined ? {} : {basedOn}}
    if (!isHeader(header)) {
        throw badState(file, 1, `${JSON.stringify(applied ?? basedOn ?? null)} is not a change id`)
    }
    let lines = [JSON.stringify(header)]
    let number = 1
    for (const [path, {id, hash, size, mtimeMs, uncertain}] of state.entries) {
        const line = {path, id, hash, size, mtimeMs, ...uncertain ? {uncertain} : {}}
        number++
        if (!isStateLine(line)) {
            throw badState(file, number, `the entry for ${JSON.stringify(path)} cannot be recorded`)
        }
        lines.push(JSON.stringify(line))
        if (lines.length === LINES_PER_WRITE) {
            yield `${lines.join('\n')}\n`
            lines = []
        }
    }
    lines.push(END)
    yield `${lines.join('\n')}\n`
}

/** Replaces the state file; when it returns, the new one is on the disk. */
export async function saveState(file: string, state: FolderState): Promise<void> {
    await replaceFile(file, async handle => {
        for (const piece of serialize(file, state)) {
            await handle.writeFile(piece)
        }
    })
}
