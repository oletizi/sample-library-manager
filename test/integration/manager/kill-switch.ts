/** Lets a test stop file operations as a kill would: nothing works afterwards, so nothing is cleaned up. */
import fs from "node:fs"
import path from "node:path"
import {FileCloner} from "@/manager/file-cloner"

/**
 * 'command' is for a runner of programs that a test puts behind the gate itself. 'mkdir' and 'rm' leave out what is only passing,
 * such as a copy that is being checked: that is 'other'.
 */
export type OperationKind = 'rename' | 'link' | 'unlink' | 'mkdir' | 'rm' | 'command' | 'other'

interface KillPlan {
    /** The operation it happens at, counted from 1. */
    readonly left: number
    /** Whether that operation is still carried out. */
    readonly afterwards: boolean
    /** Counts only these, if there are any. */
    readonly only: readonly OperationKind[]
}

let plan: KillPlan | null = null
let left = 0
let dead = false
/** Told of each operation that is done, by its number from 1. */
let watcher: ((done: number) => void) | null = null
let begun = 0

export async function gate<R>(work: () => Promise<R>, kind: OperationKind = 'other'): Promise<R> {
    if (watcher) {
        const [tell, number] = [watcher, ++begun]
        const result = await work()
        tell(number)
        return result
    }
    if (!plan) {
        return work()
    }
    if (dead) {
        throw new Error('killed')
    }
    if ((plan.only.length > 0 && !plan.only.includes(kind)) || --left > 0) {
        return work()
    }
    dead = true
    if (plan.afterwards) {
        await work()
    }
    throw new Error('killed')
}

/** Runs the work, which may be killed; true if it was. */
export async function runAndKill(killPlan: KillPlan, work: () => Promise<unknown>): Promise<boolean> {
    plan = killPlan
    left = killPlan.left
    dead = false
    try {
        await work()
    } catch (e) {
        if (!dead) {
            throw e
        }
    } finally {
        plan = null
    }
    return dead
}

/** Runs the work without killing it, and tells of each operation after it, by the number that a kill plan would give it. */
export async function runAndWatch(work: () => Promise<unknown>, onDone: (done: number) => void): Promise<void> {
    watcher = onDone
    begun = 0
    try {
        await work()
    } finally {
        watcher = null
    }
}

const PASSING = /\/(?:staging|incoming|aside)\/|\/probe-|\.new-/

/** In place of node:fs/promises, for jest.mock. */
export function killableFilePromises(): object {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const gated = <A extends unknown[], R>(work: (...args: A) => Promise<R>, kind?: OperationKind) =>
        (...args: A): Promise<R> => gate(() => work(...args), kind)
    const kindAt = (file: import('node:fs').PathLike, kind: OperationKind): OperationKind => PASSING.test(String(file)) ? 'other' : kind
    return {
        ...actual,
        chmod: gated(actual.chmod),
        mkdir: (...args: Parameters<typeof actual.mkdir>) => gate(() => actual.mkdir(...args), kindAt(args[0], 'mkdir')),
        rm: (...args: Parameters<typeof actual.rm>) => gate(() => actual.rm(...args), kindAt(args[0], 'rm')),
        rmdir: gated(actual.rmdir),
        link: gated(actual.link, 'link'), rename: gated(actual.rename, 'rename'), unlink: gated(actual.unlink, 'unlink'),
        // Flushing takes most of the time and shows nothing here, since no power is cut.
        open: async (file: string, flags?: string) => {
            const opened: import('node:fs/promises').FileHandle[] = []
            try {
                return await gate(async () => {
                    const handle = await actual.open(file, flags)
                    opened.push(handle)
                    handle.sync = async () => undefined
                    return handle
                })
            } catch (e) {
                await opened[0]?.close()
                throw e
            }
        },
    }
}

const MADE_AT = new Date('2026-01-01T00:00:00Z')

/** Copies without starting programs. All copies get one time, so that edits can keep it. */
export const killableCloner: FileCloner = {
    sharesBlocks: false,
    clone: async pairs => {
        for (const {from, to} of pairs) {
            await gate(async () => {
                fs.mkdirSync(path.dirname(to), {recursive: true})
                fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
                fs.chmodSync(to, 0o644)
                fs.utimesSync(to, MADE_AT, MADE_AT)
            })
        }
    },
}
