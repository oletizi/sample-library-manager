/**
 * A new folder for a run, removed afterwards however the run ends.
 *
 * Three processes: the script as started; the cleaner, which makes the folder and removes it; and the run.
 * The cleaner and the run have process groups of their own, so no signal for the script reaches them. The
 * script holds a pipe to the cleaner, which closes however the script goes, also when what runs it, tsx,
 * kills it for being slow to say that it got a signal. Then the cleaner stops the run and removes the folder,
 * which can go on after the shell has its prompt back.
 */
import {ChildProcess, spawn, StdioOptions} from "node:child_process"
import {mkdtempSync, realpathSync} from "node:fs"
import {rm} from "node:fs/promises"
import path from "node:path"

/** Tells a process that it is the cleaner, and below which folder to work. */
const PARENT_VARIABLE = 'SCALE_PARENT_FOLDER'
/** Tells a process that it is the run, and in which folder. */
const RUN_VARIABLE = 'SCALE_RUN_FOLDER'

/** The process that set one of those, so that one that comes from anywhere else is not obeyed. */
const BY_VARIABLE = 'SCALE_SET_BY'

/** What this process is to do. 'refused' names a variable that only the script itself may set. */
export type Role =
    | {readonly kind: 'start'}
    | {readonly kind: 'cleaner'; readonly parent: string}
    | {readonly kind: 'run'; readonly folder: string}
    | {readonly kind: 'refused'; readonly variable: string}

export function role(): Role {
    const {[RUN_VARIABLE]: folder, [PARENT_VARIABLE]: parent, [BY_VARIABLE]: setter} = process.env
    const variable = folder !== undefined ? RUN_VARIABLE : parent !== undefined ? PARENT_VARIABLE : undefined
    if (variable !== undefined && setter !== String(process.ppid)) {
        return {kind: 'refused', variable}
    }
    if (folder !== undefined) {
        return {kind: 'run', folder}
    }
    return parent !== undefined ? {kind: 'cleaner', parent} : {kind: 'start'}
}

/** The environment that gives a process its role. */
function roleEnvironment(variable: string, value: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {...process.env, [BY_VARIABLE]: String(process.pid), [variable]: value}
    if (variable === RUN_VARIABLE) {
        delete env[PARENT_VARIABLE]
    }
    return env
}

/** Runs this script again in a process group of its own. */
function again(script: string, args: readonly string[], stdio: StdioOptions, env: NodeJS.ProcessEnv): ChildProcess {
    return spawn(process.execPath, [...process.execArgv, script, ...args], {detached: true, stdio, env})
}

function ended(child: ChildProcess): Promise<number> {
    return new Promise((resolve, reject) => {
        child.on('error', reject)
        child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
    })
}

/** Kills the run and the programs it started, which are its process group, if it is still running. */
function stop({pid, exitCode, signalCode}: ChildProcess): void {
    // Once it has ended, its number can be another process's.
    if (pid === undefined || exitCode !== null || signalCode !== null) {
        return
    }
    try {
        process.kill(-pid, 'SIGKILL')
    } catch (e) {
        // There is nothing left to stop.
        if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) {
            throw e
        }
    }
}

/** Has the script run below the parent folder, and returns the code the run ended with. */
export function runAndCleanUp(parent: string, script: string, args: readonly string[]): Promise<number> {
    return ended(again(script, args, ['pipe', 'inherit', 'inherit'], roleEnvironment(PARENT_VARIABLE, parent)))
}

/** The cleaner's work. */
export async function cleanUpAfter(parent: string, script: string, args: readonly string[]): Promise<number> {
    // Whoever read the progress may be gone, which must not end this process before it has removed the folder.
    process.stderr.on('error', () => undefined)
    const folder = realpathSync(mkdtempSync(path.join(parent, 'scale-')))
    try {
        const run = again(script, args, ['ignore', 'inherit', 'inherit'], roleEnvironment(RUN_VARIABLE, folder))
        process.stdin.on('end', () => stop(run))
        process.stdin.resume()
        return await ended(run)
    } finally {
        process.stderr.write('removing the files...\n')
        await rm(folder, {recursive: true, force: true, maxRetries: 10, retryDelay: 200})
        process.stdin.destroy()
    }
}
