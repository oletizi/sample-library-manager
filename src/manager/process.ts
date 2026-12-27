import {ChildProcessWithoutNullStreams, spawn, SpawnOptionsWithoutStdio} from "node:child_process"
import {existsSync} from "node:fs"
import path from "node:path"
import {Writable} from "node:stream"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"

export interface RunOptions {
    readonly cwd?: string
    readonly input?: Iterable<string | Buffer>
    readonly env?: Record<string, string>
}

export interface CommandRunner {
    /**
     * Runs a program and returns its standard output. A non-zero exit, or one before all the input was taken,
     * is COMMAND_FAILED with standard error first in the details, then any standard output. A program that
     * is not installed is TOOL_MISSING. An error thrown by the input stops the program and is passed on.
     */
    run(command: string, args: readonly string[], options?: RunOptions): Promise<Buffer>
}

/** How much of a failed program's output is kept in the error. */
const FAILED_OUTPUT_LIMIT = 64 * 1024

/** How much of a failed program's arguments is quoted in the message: they can be thousands of paths. */
const QUOTED_ARGUMENTS_LIMIT = 200

function quoted(args: readonly string[]): string {
    const all = args.join(' ')
    return all.length <= QUOTED_ARGUMENTS_LIMIT ? all : `${all.slice(0, QUOTED_ARGUMENTS_LIMIT)}...`
}

function environment(command: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {...process.env, LC_ALL: 'C'}
    if (path.basename(command) === 'git') {
        // Inherited variables such as GIT_DIR would redirect git, and the owner's settings could run hooks.
        for (const name of Object.keys(env)) {
            if (name.startsWith('GIT_')) {
                delete env[name]
            }
        }
        env.GIT_CONFIG_GLOBAL = '/dev/null'
        env.GIT_CONFIG_NOSYSTEM = '1'
    }
    return {...env, ...extra}
}

function drained(stdin: Writable): Promise<void> {
    return new Promise(resolve => {
        const done = () => {
            stdin.off('drain', done)
            stdin.off('close', done)
            resolve()
        }
        stdin.on('drain', done)
        stdin.on('close', done)
    })
}

/** Writes the input no faster than the child takes it; false if the child went before taking it all. */
async function feed(stdin: Writable, input: Iterable<string | Buffer>): Promise<boolean> {
    for (const chunk of input) {
        if (stdin.destroyed) {
            return false
        }
        if (!stdin.write(chunk) && !stdin.closed) {
            await drained(stdin)
        }
    }
    stdin.end()
    return true
}

function startFailure(command: string, cwd: SpawnOptionsWithoutStdio['cwd'], error: unknown): ManagerError {
    // A missing working folder is reported with the same code as a missing program.
    if (errorCode(error) === 'ENOENT' && (cwd === undefined || existsSync(cwd))) {
        return new ManagerError('TOOL_MISSING', `${command} is not installed`, [command])
    }
    const message = error instanceof Error ? error.message : String(error)
    return new ManagerError('COMMAND_FAILED', `Could not run ${command}: ${message}`, [message])
}

/**
 * Starts a program with pipes for its input and output, and returns once it runs. One that is not installed
 * is TOOL_MISSING; any other failure to start is COMMAND_FAILED. The streams must not be touched earlier:
 * when this process has too many files open, there are none.
 */
export function startProgram(
    command: string, args: readonly string[], options: SpawnOptionsWithoutStdio): Promise<ChildProcessWithoutNullStreams> {
    return new Promise((resolve, reject) => {
        try {
            const child = spawn(command, args, options)
            child.on('error', error => reject(startFailure(command, options.cwd, error)))
            child.on('spawn', () => resolve(child))
        } catch (e) {
            // Some failures, such as too long a list of arguments, are thrown instead.
            reject(startFailure(command, options.cwd, e))
        }
    })
}

async function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    const child = await startProgram(command, args, {cwd: options.cwd, env: environment(command, options.env)})
    const out: Buffer[] = []
    const err: Buffer[] = []
    let brokenPipe: Error | undefined
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.stdin.on('error', error => brokenPipe = error)
    const closed = new Promise<number | null>(resolve => child.on('close', code => resolve(code)))

    let fedAll: boolean
    try {
        fedAll = await feed(child.stdin, options.input ?? [])
    } catch (e) {
        // Kill before the pipe is closed, so the child never takes a cut-off input for a whole one.
        child.kill('SIGKILL')
        await closed
        throw e
    }

    const status = await closed
    if (status === 0 && fedAll && !brokenPipe) {
        return Buffer.concat(out)
    }
    const stderr = Buffer.concat(err).toString()
    const stdout = Buffer.concat(out).subarray(-FAILED_OUTPUT_LIMIT).toString()
    const reason = status === 0 ? 'stopped before taking all its input' : `failed (${status ?? child.signalCode})`
    throw new ManagerError('COMMAND_FAILED', `${command} ${quoted(args)} ${reason}: ${stderr}`,
        stdout === '' ? [stderr] : [stderr, stdout])
}

export function createCommandRunner(): CommandRunner {
    return {run}
}
