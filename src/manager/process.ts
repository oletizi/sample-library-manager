import {ChildProcessWithoutNullStreams, spawn, SpawnOptionsWithoutStdio} from "node:child_process"
import {existsSync} from "node:fs"
import path from "node:path"
import {Writable} from "node:stream"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"

/** How a program ended that did not succeed. */
export interface FailedRun {
    /** Null if a signal ended it. */
    readonly status: number | null
    readonly stdout: Buffer
    readonly stderr: Buffer
    /** It was stopped because it printed more than `maxOutput`. What it had printed until then is here. */
    readonly isTooMuch: boolean
    /** It was stopped because it had not ended after `maxMs`. */
    readonly isTooLate: boolean
}

export interface RunOptions {
    readonly cwd?: string
    readonly input?: Iterable<string | Buffer>
    readonly env?: Record<string, string>
    /** The program is stopped, and has failed, once it has printed more bytes than this on one of its two outputs. */
    readonly maxOutput?: number
    /** The program is stopped, and has failed, if it still runs after this many milliseconds. */
    readonly maxMs?: number
    /** The program is stopped, and has failed, once its standard error has this: for one that gives up but does not end. */
    readonly stopAt?: RegExp
    /** If the program is stopped, so are those that it has started. Git leaves its ssh behind, which could wait for ever. */
    readonly endsAll?: boolean
    /** Gives the error for a program that ran but failed, in the place of COMMAND_FAILED; null if it is to be that. */
    readonly failure?: (failed: FailedRun) => Error | null
}

export interface CommandRunner {
    /**
     * Runs a program and returns its standard output. It has failed if it exits with another code than 0 or before all
     * the input was taken, or if it was stopped for `maxOutput`, `maxMs` or `stopAt`. That is COMMAND_FAILED with standard
     * error first in the details, then any standard output, or else what `failure` makes of it. A program that is not
     * installed is TOOL_MISSING. An error thrown by the input stops the program and is passed on.
     */
    run(command: string, args: readonly string[], options?: RunOptions): Promise<Buffer>
}

/** How long a program that is told to end may take for that. */
const GRACE_MS = 2000

/** What `stopAt` looks for can come in two pieces, but is no longer than this. */
const LONGEST_SIGN = 200

/** How much of a failed program's output is kept in the error. */
const FAILED_OUTPUT_LIMIT = 64 * 1024

/** How much of a failed program's arguments is quoted in the message: they can be thousands of paths. */
const QUOTED_ARGUMENTS_LIMIT = 200

function quoted(args: readonly string[]): string {
    const all = args.join(' ')
    return all.length <= QUOTED_ARGUMENTS_LIMIT ? all : `${all.slice(0, QUOTED_ARGUMENTS_LIMIT)}...`
}

function removeVariables(env: NodeJS.ProcessEnv, prefix: string): void {
    Object.keys(env).filter(name => name.startsWith(prefix)).forEach(name => delete env[name])
}

function environment(command: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {...process.env, LC_ALL: 'C'}
    const program = path.basename(command)
    if (program === 'rsync') {
        // Such as RSYNC_PROTECT_ARGS, which changes how the two sides talk.
        removeVariables(env, 'RSYNC_')
    }
    if (program === 'git') {
        // Inherited variables such as GIT_DIR would redirect git, and the owner's settings could run hooks.
        removeVariables(env, 'GIT_')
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

/** One program that runs. When it was started tells it from a later one with the same number. */
interface Running {
    readonly id: number
    readonly parent: number
    readonly since: string
}

/** Empty if the system does not tell. */
async function runningNow(): Promise<readonly Running[]> {
    const listed = (await run('ps', ['-A', '-o', 'pid=,ppid=,lstart=']).catch(() => '')).toString()
    return listed.split('\n').map(line => {
        const [id, parent, ...since] = line.trim().split(/\s+/)
        return {id: Number(id), parent: Number(parent), since: since.join(' ')}
    })
}

/** What a program has started, what that has started, and so on. */
function startedBy(program: number, running: readonly Running[]): readonly Running[] {
    const found = running.filter(({parent}) => parent === program)
    for (const {id} of found) {
        found.push(...running.filter(({parent}) => parent === id))
    }
    return found
}

function signal(programs: readonly Running[], name: NodeJS.Signals): void {
    for (const {id} of programs) {
        try {
            process.kill(id, name)
        } catch (e) {
            // It has ended by itself, or is not ours to end.
            if (errorCode(e) !== 'ESRCH' && errorCode(e) !== 'EPERM') {
                throw e
            }
        }
    }
}

/** Asks what a program has started to end, and makes it end if it does not. */
async function endStartedBy(program: number): Promise<void> {
    const started = startedBy(program, await runningNow())
    signal(started, 'SIGTERM')
    if (started.length > 0) {
        setTimeout(async () => {
            const still = await runningNow()
            signal(started.filter(({id, since}) => still.some(other => other.id === id && other.since === since)), 'SIGKILL')
        }, GRACE_MS)
    }
}

async function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    const child = await startProgram(command, args, {cwd: options.cwd, env: environment(command, options.env)})
    const {maxOutput = Infinity, maxMs, stopAt} = options
    const out: Buffer[] = []
    const err: Buffer[] = []
    let isTooMuch = false
    let isTooLate = false
    let hasGivenUp = false
    let isStopping = false
    let killing: NodeJS.Timeout | undefined
    const stop = async (): Promise<void> => {
        if (killing === undefined && !isStopping) {
            isStopping = true
            if (options.endsAll === true && child.pid !== undefined) {
                // While they can still be found by the program that started them.
                await endStartedBy(child.pid)
                if (child.exitCode !== null || child.signalCode !== null) {
                    return
                }
            }
            // Asked first, so that ssh can also end what it has started itself.
            child.kill('SIGTERM')
            killing = setTimeout(() => child.kill('SIGKILL'), GRACE_MS)
            // Another program that got its outputs from it could keep them open for ever.
            const letGo = (): void => [child.stdout, child.stderr].forEach(stream => stream.destroy())
            if (child.exitCode !== null || child.signalCode !== null) {
                letGo()
            } else {
                child.once('exit', letGo)
            }
        }
    }
    const keepIn = (kept: Buffer[]): (chunk: Buffer) => void => {
        let size = 0
        return chunk => {
            size += chunk.length
            if (size > maxOutput) {
                isTooMuch = true
                void stop()
            }
            // What still comes until it is gone is dropped.
            if (!isTooMuch) {
                kept.push(chunk)
            }
        }
    }
    let brokenPipe: Error | undefined
    let lastSaid = ''
    child.stdout.on('data', keepIn(out))
    child.stderr.on('data', keepIn(err))
    if (stopAt) {
        child.stderr.on('data', chunk => {
            lastSaid = lastSaid.slice(-LONGEST_SIGN) + String(chunk)
            if (stopAt.test(lastSaid)) {
                hasGivenUp = true
                void stop()
            }
        })
    }
    child.stdin.on('error', error => brokenPipe = error)
    const closed = new Promise<number | null>(resolve => child.on('close', code => resolve(code)))
    const ending = maxMs === undefined ? undefined : setTimeout(() => {
        isTooLate = true
        void stop()
    }, maxMs)
    void closed.then(() => {
        clearTimeout(ending)
        clearTimeout(killing)
    })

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
    if (status === 0 && fedAll && !brokenPipe && !isTooMuch && !isTooLate && !hasGivenUp) {
        return Buffer.concat(out)
    }
    const told = options.failure?.({status, stdout: Buffer.concat(out), stderr: Buffer.concat(err), isTooMuch, isTooLate})
    if (told) {
        throw told
    }
    const stderr = Buffer.concat(err).toString()
    const stdout = Buffer.concat(out).subarray(-FAILED_OUTPUT_LIMIT).toString()
    const reason = isTooMuch ? `was stopped, as it printed more than ${maxOutput} bytes`
        : isTooLate && maxMs !== undefined ? `was stopped, as it still ran after ${maxMs / 1000} s`
            : hasGivenUp ? 'was stopped after it gave up'
                : status === 0 ? 'stopped before taking all its input' : `failed (${status ?? child.signalCode})`
    throw new ManagerError('COMMAND_FAILED', `${command} ${quoted(args)} ${reason}: ${stderr}`,
        stdout === '' ? [stderr] : [stderr, stdout])
}

/**
 * Runs a program with the input and outputs of this process, and returns its exit code, or null if a signal ended it. One
 * that is not installed is TOOL_MISSING.
 */
export function runInPlace(command: string, args: readonly string[], cwd: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd, env: environment(command), stdio: 'inherit'})
        child.once('error', error => reject(startFailure(command, cwd, error)))
        child.once('exit', code => resolve(code))
    })
}

export function createCommandRunner(): CommandRunner {
    return {run}
}
