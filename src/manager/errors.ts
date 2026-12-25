export type ErrorCode =
    | 'BAD_PATH'
    | 'PATH_TAKEN'
    | 'BAD_RECORD'
    | 'COMMAND_FAILED'
    | 'TOOL_MISSING'
    | 'STALE_PLAN'
    | 'LOCKED'
    | 'FOLDER_UNAVAILABLE'
    | 'NO_BLOCK_SHARING'
    | 'UNRECORDED_EDITS'
    | 'UNSUPPORTED_FILE'
    | 'NOT_FOUND'
    | 'NOTHING_TO_DO'
    | 'MISSING_CONTENT'
    | 'ALREADY_EXISTS'
    | 'NEEDS_CONFIRMATION'
    | 'NO_LIBRARY'

/** The error the sample library manager raises; callers branch on `code`. */
export class ManagerError extends Error {
    readonly code: ErrorCode
    readonly details: readonly string[]

    constructor(code: ErrorCode, message: string, details: readonly string[] = []) {
        super(message)
        this.name = 'ManagerError'
        this.code = code
        this.details = details
    }
}
