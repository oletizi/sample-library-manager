/** What every command is given, and what it ends with. */
import {Arguments} from "@/cli/args"
import {LibraryDeps} from "@/manager/sample-library"

export interface CliIo {
    readonly out: (line: string) => void
    readonly err: (line: string) => void
    /** Whether somebody watches what `err` prints. */
    readonly isErrTerminal: boolean
    /** Null when there is nobody to ask. */
    readonly confirm: ((question: string) => Promise<boolean>) | null
    readonly env: NodeJS.ProcessEnv
    readonly cwd: string
}

/** What a command ends with: `lines` for people, `value` for --json. */
export interface Outcome {
    readonly code: number
    readonly value: unknown
    readonly lines: readonly string[]
}

export interface Context {
    readonly args: Arguments
    readonly io: CliIo
    readonly deps: LibraryDeps
    readonly json: boolean
    /** Prints before the command has ended; nothing with --json. */
    readonly say: (line: string) => void
}

export function done(value: unknown, lines: readonly string[], code = 0): Outcome {
    return {code, value, lines}
}
