/**
 * Shows whether two libraries use one store folder, be it through a link or because both are given the same place. Then a file that one of
 * them removes is gone from both, and what one has is no proof of a second copy. The machine that asks puts an empty file with a name that
 * nobody else can know into its store, and the one that answers looks for that name in its own.
 */
import {randomUUID} from "node:crypto"
import {lstat, open, readdir, unlink} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, thenCleanUp} from "@/manager/files"
import {statsIfAny} from "@/manager/layout"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** With the ID in it, so that of two machines with one store neither clears away what the other one asks with. */
const beginning = (machine: string): string => `.asking-${machine}-`

/** A name for one question of this machine. */
export const markFor = (machine: string): string => `${beginning(machine)}${randomUUID()}`

/** Whether the whole of it is such a name of this machine. It can come from anybody, and becomes part of a path. */
export const isMarkOf = (name: string, machine: string): boolean =>
    name.startsWith(beginning(machine)) && UUID.test(name.slice(beginning(machine).length))

export function requireMark(name: string, asker: string): void {
    if (!isMarkOf(name, asker)) {
        throw new ManagerError('PEER_FAILED', `Not a mark of the machine that asks: ${JSON.stringify(name.slice(0, 200))}`)
    }
}

/** Whether something in the store has this name, which `requireMark` has let pass. */
export const hasMark = async (store: string, name: string): Promise<boolean> => await statsIfAny(lstat, path.join(store, name)) !== null

export interface StoreMark {
    readonly name: string
    /** An answer that does not know of the file is only worth something if that was there all the time. */
    requireThere(): Promise<void>
}

/** Does the work while a file with a new name is in the store, and removes that however the work ends. */
export async function withMark(store: string, machine: string, work: (mark: StoreMark) => Promise<void>): Promise<void> {
    const name = markFor(machine)
    const file = path.join(store, name)
    await (await open(file, 'wx')).close()
    await thenCleanUp(() => work({
        name,
        async requireThere() {
            if (!await hasMark(store, name)) {
                throw new ManagerError('FOLDER_UNAVAILABLE', `The file ${file} was removed while another machine was asked about the stored `
                    + 'audio, so nobody can tell whether both use one store folder', [file])
            }
        },
    }), () => unlink(file))
}

/**
 * Clears what a question of this machine that was killed has left. Only for whoever holds `sync.lock`, or it could take the mark of a sync
 * that is just asking.
 */
export async function sweepMarks(store: string, machine: string): Promise<void> {
    try {
        for (const name of (await readdir(store)).filter(each => isMarkOf(each, machine))) {
            await unlink(path.join(store, name))
        }
    } catch (e) {
        // Nothing reads such a file, so it can stay. If nothing can be altered in the store, the next question tells so.
        if (errorCode(e) === undefined) {
            throw e
        }
    }
}
