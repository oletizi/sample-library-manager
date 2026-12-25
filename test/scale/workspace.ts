/**
 * A new folder for a run, removed afterwards however the run ends. The run happens in a second process, so
 * that this one stays free to answer signals: what runs the script, tsx, kills a process that is too busy to
 * say it got one, and with it any removal that process was doing.
 */
import {ChildProcess, spawn} from "node:child_process"
import {mkdtempSync, realpathSync} from "node:fs"
import {rm} from "node:fs/promises"
import path from "node:path"

/** Tells the second process that it is the run, and in which folder. */
const FOLDER_VARIABLE = 'SCALE_RUN_FOLDER'

/** The folder to run in, if this process is the run. */
export const runFolder = (): string | undefined => process.env[FOLDER_VARIABLE]

function ended(child: ChildProcess): Promise<number> {
    return new Promise((resolve, reject) => {
        child.on('error', reject)
        child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
    })
}

/** Kills the run and the programs it started: they are a process group of their own. */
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

/** Runs the script again in a new folder below the parent, and returns the code it ended with. */
export async function runInNewFolder(parent: string, script: string, args: readonly string[]): Promise<number> {
    const folder = realpathSync(mkdtempSync(path.join(parent, 'scale-')))
    let interrupted: number | undefined
    try {
        const child = spawn(process.execPath, [...process.execArgv, script, ...args],
            {detached: true, stdio: 'inherit', env: {...process.env, [FOLDER_VARIABLE]: folder}})
        for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
            process.on(signal, () => {
                interrupted ??= code
                stop(child)
            })
        }
        const code = await ended(child)
        return interrupted ?? code
    } finally {
        process.stderr.write('removing the files...\n')
        await rm(folder, {recursive: true, force: true, maxRetries: 10, retryDelay: 200})
    }
}
