import {randomUUID} from "node:crypto"
import {readFile, rename, rm, unlink, writeFile} from "node:fs/promises"
import os from "node:os"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushFile, moveWithoutReplacing, temporaryName, thenCleanUp} from "@/manager/files"
import {UUID} from "@/manager/record"

/** The machine's clock in milliseconds and seconds since it started; tests give their own. */
export interface SystemClock {
    now(): number
    uptime(): number
}

const SYSTEM: SystemClock = {now: () => Date.now(), uptime: () => os.uptime()}

/** Allows for uptime being whole seconds and the clock being adjusted a little. */
const BOOT_MARGIN = 5000

interface Holder {
    readonly pid: number
    readonly host: string
    readonly purpose: string
    readonly token: string
    readonly createdAt: number
}

function isHolder(value: unknown): value is Holder {
    return typeof value === 'object' && value !== null
        && 'pid' in value && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0
        && 'host' in value && typeof value.host === 'string'
        && 'purpose' in value && typeof value.purpose === 'string'
        // The token becomes part of a file name.
        && 'token' in value && typeof value.token === 'string' && UUID.test(value.token)
        && 'createdAt' in value && typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
}

/** Null when there is no such file; LOCKED when it cannot be understood. */
async function readHolder(file: string): Promise<Holder | null> {
    let value: unknown
    try {
        value = JSON.parse(await readFile(file, 'utf8'))
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return null
        }
        // Errors from reading have a code; a parse error has none and leaves the value unusable.
        if (errorCode(e) !== undefined) {
            throw e
        }
    }
    if (!isHolder(value)) {
        throw new ManagerError('LOCKED', `Locked by a lock file that cannot be read. If no operation is running, `
            + `remove ${file}`, [file])
    }
    return value
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (e) {
        return errorCode(e) !== 'ESRCH'
    }
}

/** A process on another host cannot be asked about, so it is never taken for dead. */
function isDead(holder: Holder, system: SystemClock): boolean {
    if (holder.host !== os.hostname()) {
        return false
    }
    const started = system.now() - system.uptime() * 1000
    return holder.createdAt < started - BOOT_MARGIN || !isRunning(holder.pid)
}

function lockedBy(holder: Holder, file: string): ManagerError {
    const where = holder.host === os.hostname() ? '' : ` on host ${holder.host}`
    return new ManagerError('LOCKED', `Locked for ${holder.purpose} by process ${holder.pid}${where}. `
        + `If that is not running, remove ${file}`, [file])
}

/** Writes the holder whole to a new file beside the lock, so that no lock is ever seen half written. */
async function prepare(file: string, holder: Holder): Promise<string> {
    const temporary = temporaryName(file)
    await writeFile(temporary, JSON.stringify(holder), {flag: 'wx'})
    await flushFile(temporary)
    return temporary
}

/** Gives the name to a new file holding the holder; false if the name is taken. */
async function create(name: string, file: string, holder: Holder): Promise<boolean> {
    const temporary = await prepare(file, holder)
    try {
        await moveWithoutReplacing(temporary, name)
        return true
    } catch (e) {
        await rm(temporary, {force: true})
        if (e instanceof ManagerError && e.code === 'PATH_TAKEN') {
            return false
        }
        throw e
    }
}

/*
 * Takeover. The right to replace the dead lock with token T belongs to whoever creates the claim file
 * "<lock>.takeover-T". If a claimer dies, the next claim is named after its token, and so on, so only the
 * one live process at the end of that chain may act. Having claimed, it reads the lock again: tokens never
 * come back, so if the lock still holds T, nobody else can change it (its owner is dead, and a new lock
 * cannot be created while the name exists) and it is safe to rename our own lock over it. The name is never
 * free in between. Someone who claims late, after the claims are removed, finds another token and stops.
 */
async function takeOver(file: string, dead: Holder, mine: Holder, system: SystemClock): Promise<boolean> {
    const earlier: string[] = []
    let last = dead
    let claim = `${file}.takeover-${last.token}`
    while (!await create(claim, file, mine)) {
        const claimer = await readHolder(claim)
        if (claimer === null) {
            return false
        }
        if (!isDead(claimer, system)) {
            throw lockedBy(claimer, claim)
        }
        earlier.push(claim)
        last = claimer
        claim = `${file}.takeover-${last.token}`
    }
    let taken = false
    await thenCleanUp(async () => {
        if ((await readHolder(file))?.token !== dead.token) {
            return
        }
        const temporary = await prepare(file, mine)
        await thenCleanUp(() => rename(temporary, file), () => rm(temporary, {force: true}))
        taken = true
    }, () => rm(claim, {force: true}))
    if (taken) {
        for (const old of earlier) {
            await rm(old, {force: true})
        }
    }
    return taken
}

async function acquire(file: string, mine: Holder, system: SystemClock): Promise<void> {
    // Another round is needed only when the lock changed hands while we looked at it.
    for (let attempt = 0; attempt < 10; attempt++) {
        if (await create(file, file, mine)) {
            return
        }
        const holder = await readHolder(file)
        if (holder === null) {
            continue
        }
        if (!isDead(holder, system)) {
            throw lockedBy(holder, file)
        }
        if (await takeOver(file, holder, mine, system)) {
            return
        }
    }
    throw new ManagerError('LOCKED', `The lock keeps changing hands; try again: ${file}`, [file])
}

async function release(file: string, token: string): Promise<void> {
    if ((await readHolder(file))?.token === token) {
        await unlink(file)
    }
}

/** Runs the work while holding the lock file, or throws LOCKED at once if another operation holds it. */
export async function withLock<T>(
    file: string, purpose: string, work: () => Promise<T>, system: SystemClock = SYSTEM): Promise<T> {
    const mine: Holder = {
        pid: process.pid, host: os.hostname(), purpose, token: randomUUID(), createdAt: system.now(),
    }
    await acquire(file, mine, system)
    const results: T[] = []
    await thenCleanUp(async () => {
        results.push(await work())
    }, () => release(file, mine.token))
    return results[0]
}
