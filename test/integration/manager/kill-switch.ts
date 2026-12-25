/** Lets a test stop file operations as a kill would: nothing works afterwards, so nothing is cleaned up. */
import fs from "node:fs"
import path from "node:path"
import {FileCloner} from "@/manager/file-cloner"

export type OperationKind = 'rename' | 'link' | 'unlink' | 'other'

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

export async function gate<R>(work: () => Promise<R>, kind: OperationKind = 'other'): Promise<R> {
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

/** In place of node:fs/promises, for jest.mock. */
export function killableFilePromises(): object {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const gated = <A extends unknown[], R>(work: (...args: A) => Promise<R>, kind?: OperationKind) =>
        (...args: A): Promise<R> => gate(() => work(...args), kind)
    return {
        ...actual,
        chmod: gated(actual.chmod), mkdir: gated(actual.mkdir), rm: gated(actual.rm), rmdir: gated(actual.rmdir),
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
