/** What an error is called on the command line. */
import {UsageError} from "@/cli/args"
import {ManagerError} from "@/manager/errors"
import {ChangeId} from "@/manager/types"

export interface ErrorParts {
    readonly code: string
    readonly message: string
    readonly details: readonly string[]
    /** Absent unless the error names a change. */
    readonly change?: ChangeId
}

export function errorParts(error: unknown): ErrorParts {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof ManagerError) {
        const {code, details, change} = error
        return {code, message, details, change}
    }
    return {code: error instanceof UsageError ? 'BAD_USAGE' : 'UNEXPECTED', message, details: []}
}
