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

/** The folder to run in, if this process is the run. */
export const runFolder = (): string | undefined => process.env[RUN_VARIABLE]

/** The folder to work below, if this process is the cleaner. */
export const cleanerParent = (): string | undefined => process.env[PARENT_VARIABLE]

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

/** Kills the run and the programs it started, which are its process group. */
function stop({pid}: ChildProcess): void {
    if (pid === undefined) {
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
    return ended(again(script, args, ['pipe', 'inherit', 'inherit'], {...process.env, [PARENT_VARIABLE]: parent}))
}

/** The cleaner's work. */
export async function cleanUpAfter(parent: string, script: string, args: readonly string[]): Promise<number> {
    // Whoever read the progress may be gone, which must not end this process before it has removed the folder.
    process.stderr.on('error', () => undefined)
    const folder = realpathSync(mkdtempSync(path.join(parent, 'scale-')))
    try {
        const env: NodeJS.ProcessEnv = {...process.env, [RUN_VARIABLE]: folder}
        const run = again(script, args, ['ignore', 'inherit', 'inherit'], env)
        process.stdin.on('end', () => stop(run))
        process.stdin.resume()
        return await ended(run)
    } finally {
        process.stderr.write('removing the files...\n')
        await rm(folder, {recursive: true, force: true, maxRetries: 10, retryDelay: 200})
        process.stdin.destroy()
    }
}
