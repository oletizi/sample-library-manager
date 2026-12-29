import {ChildProcessWithoutNullStreams} from "node:child_process"
import {readFile, writeFile} from "node:fs/promises"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {ManagerError} from "@/manager/errors"
import {thenCleanUp} from "@/manager/files"
import {startProgram} from "@/manager/process"

/** The exit code of lockf and flock here when another process holds the lock. */
const HELD = 75

/** How long to wait before a lock is tried again. */
const AGAIN_MS = 200

/** Says it has the lock, then keeps it until its input closes, which it also does if this process dies. */
const KEEP = ['/bin/sh', '-c', 'echo ready; exec /bin/cat']

/** The system's own file lock: it is freed by the system however its holder ends. */
function holderCommand(file: string): [string, string[]] {
    if (process.platform === 'darwin') {
        return ['/usr/bin/lockf', ['-k', '-s', '-t', '0', file, ...KEEP]]
    }
    if (process.platform === 'linux') {
        return ['flock', ['-n', '-E', `${HELD}`, file, ...KEEP]]
    }
    throw new ManagerError('TOOL_MISSING', `No file lock for ${process.platform}: only macOS and Linux are supported`)
}

interface Ending {
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
}

interface Referable {
    ref(): void
    unref(): void
}

function isReferable(value: object): value is Referable {
    return 'ref' in value && typeof value.ref === 'function' && 'unref' in value && typeof value.unref === 'function'
}

/** Whether the holder keeps this process running. */
function keepRunning(child: ChildProcessWithoutNullStreams, keep: boolean): void {
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) {
        if (isReferable(handle)) {
            handle[keep ? 'ref' : 'unref']()
        }
    }
}

/** For the LOCKED message only: what the holder wrote into the lock file, if it can be read. */
async function inUse(file: string): Promise<ManagerError> {
    let by = ''
    try {
        const value: unknown = JSON.parse(await readFile(file, 'utf8'))
        if (typeof value === 'object' && value !== null
            && 'purpose' in value && typeof value.purpose === 'string'
            && 'pid' in value && typeof value.pid === 'number') {
            by = ` for ${value.purpose} (process ${value.pid})`
        }
    } catch {
        // The lock is held whatever the file says.
    }
    return new ManagerError('LOCKED', `The library is in use${by}. Lock file: ${file}`, [file])
}

/** Takes the lock, or throws; returns the release, which throws if the lock was lost meanwhile. */
async function hold(file: string): Promise<() => Promise<void>> {
    const [command, args] = holderCommand(file)
    // Detached, so that Ctrl-C in the terminal does not free the lock while the work is still finishing.
    const child = await startProgram(command, args, {detached: true, env: process.env})
    let stderr = ''
    child.stderr.on('data', data => stderr += data)
    // A holder that is gone is noticed by how it ended.
    child.stdin.on('error', () => undefined)
    let exited = false
    child.on('exit', () => exited = true)
    const closed = new Promise<Ending>(resolve => child.on('close', (code, signal) => resolve({code, signal})))
    const ready = await new Promise<boolean>(resolve => {
        // The only output is "ready".
        child.stdout.on('data', () => resolve(true))
        void closed.then(() => resolve(false))
    })
    if (!ready) {
        const {code, signal} = await closed
        if (code === HELD) {
            throw await inUse(file)
        }
        throw new ManagerError('COMMAND_FAILED',
            `${command} could not lock ${file} (${signal ?? `exit code ${code}`}): ${stderr.trim()}`, [file])
    }
    keepRunning(child, false)
    return async () => {
        const early = exited
        keepRunning(child, true)
        child.stdin.end()
        const {code, signal} = await closed
        if (early || code !== 0) {
            throw new ManagerError('COMMAND_FAILED', `The lock was lost while the work ran: ${command} ended `
                + `(${signal ?? `exit code ${code}`}) ${stderr.trim()}. Lock file: ${file}`, [file])
        }
    }
}

/**
 * Runs the work while holding the lock on the file, or throws LOCKED at once if another operation holds
 * it. The file stays on disk: the lock belongs to it, so it must never be removed or replaced.
 */
export async function withLock<T>(file: string, purpose: string, work: () => Promise<T>): Promise<T> {
    // Absolute, so that the name is never taken for an option.
    const lockFile = path.resolve(file)
    const release = await hold(lockFile)
    const results: T[] = []
    await thenCleanUp(async () => {
        // In place, for the message another process gives.
        await writeFile(lockFile, JSON.stringify({pid: process.pid, purpose}))
        results.push(await work())
    }, release)
    return results[0]
}

/** The same, but if another operation holds the lock, waits for it for so many milliseconds before it throws LOCKED. */
export async function withLockInTime<T>(file: string, purpose: string, maxMs: number, work: () => Promise<T>): Promise<T> {
    for (const end = Date.now() + maxMs; ; await sleep(AGAIN_MS)) {
        let hasBegun = false
        try {
            return await withLock(file, purpose, () => {
                hasBegun = true
                return work()
            })
        } catch (e) {
            if (hasBegun || !(e instanceof ManagerError) || e.code !== 'LOCKED' || Date.now() >= end) {
                throw e
            }
        }
    }
}
