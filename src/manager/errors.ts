import {ChangeId} from "@/manager/types"

const ERROR_CODES = [
    'BAD_PATH',
    'PATH_TAKEN',
    'BAD_RECORD',
    /** The journal of another machine cannot be taken in, and nothing was changed here. */
    'JOURNAL_REFUSED',
    'COMMAND_FAILED',
    'TOOL_MISSING',
    'STALE_PLAN',
    'LOCKED',
    'FOLDER_UNAVAILABLE',
    'NO_BLOCK_SHARING',
    'UNRECORDED_EDITS',
    'UNSUPPORTED_FILE',
    /** What is asked for needs the content of a file that cannot be read, or a folder of which nobody can tell what is in it. */
    'UNREADABLE_FILE',
    'NOT_FOUND',
    'NOTHING_TO_DO',
    'MISSING_CONTENT',
    'ALREADY_EXISTS',
    'NEEDS_CONFIRMATION',
    'NO_LIBRARY',
    /** The change is in the journal, but the sample folder has yet to follow it. */
    'RECORDED_NOT_APPLIED',
    /** No connection to another machine, or it broke. */
    'UNREACHABLE',
    /** Another machine answered, but not as our program does, or cannot be asked as it is given. */
    'PEER_FAILED',
    'NO_SPACE',
    /** What was chosen for a folder of an older copy contradicts itself, or there is no such folder. */
    'BAD_CHOICE',
    /** An archive was to hold only a part of the library, or a machine that does so was to become an archive. */
    'ARCHIVE_HOLDS_ALL',
] as const

export type ErrorCode = typeof ERROR_CODES[number]

const KNOWN: ReadonlySet<unknown> = new Set(ERROR_CODES)

export function isErrorCode(value: unknown): value is ErrorCode {
    return KNOWN.has(value)
}

/** Details by which the program tells one refusal of another machine from others with the same code. They say nothing to an owner. */
export const MARKS = {
    /** The machine that was asked has the same ID as the one that asks. */
    sameId: 'same-id',
    /** The history lacks what the same machine had before. */
    older: 'older',
    /** The program or the journal there is of another version. */
    protocol: 'protocol', format: 'format',
} as const

const MARKED: ReadonlySet<string> = new Set<ErrorCode>(['PEER_FAILED', 'JOURNAL_REFUSED'])
const ALL_MARKS: ReadonlySet<string> = new Set(Object.values(MARKS))

/** The error the sample library manager raises; callers branch on `code`. */
export class ManagerError extends Error {
    readonly code: ErrorCode
    readonly details: readonly string[]
    /** The change that was recorded, with RECORDED_NOT_APPLIED. */
    readonly change?: ChangeId

    constructor(code: ErrorCode, message: string, details: readonly string[] = [], change?: ChangeId) {
        super(message)
        this.name = 'ManagerError'
        this.code = code
        this.details = details
        this.change = change
    }
}

/** The details that can be of use to an owner. */
export const toldDetails = ({code, details}: {readonly code: string; readonly details: readonly string[]}): readonly string[] =>
    MARKED.has(code) ? details.filter(detail => !ALL_MARKS.has(detail)) : details
