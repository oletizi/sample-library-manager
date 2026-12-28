/** What every command starts from. */
import {rm} from "node:fs/promises"
import path from "node:path"
import {statsIfAllowed} from "@/cli/args"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {shellWord} from "@/manager/addresses"
import {dropJoining} from "@/manager/joining-file"
import {configFile, Layout, LibraryConfig, loadConfig, saveConfig} from "@/manager/layout"
import {createCommandRunner} from "@/manager/process"
import {DEFAULT_SETTLE_MS, LibraryDeps} from "@/manager/sample-library"

export function defaultDeps(): LibraryDeps {
    return {
        runner: createCommandRunner(), now: () => new Date(), settleMs: DEFAULT_SETTLE_MS, onStep: () => undefined, ssh: ['ssh'],
    }
}

export function configPath({env, cwd}: {readonly env: NodeJS.ProcessEnv; readonly cwd: string}): string {
    return path.resolve(cwd, configFile(env))
}

export async function isSameFolder(one: string, other: string): Promise<boolean> {
    const [a, b] = [await statsIfAllowed(one), await statsIfAllowed(other)]
    return one === other || (a !== null && b !== null && a.dev === b.dev && a.ino === b.ino)
}

/** Does work that makes a library for a sample folder. If its disk cannot share blocks, tells how to accept that. */
export async function askingForSpace<T>(folder: string, work: () => Promise<T>): Promise<T> {
    try {
        return await work()
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'NO_BLOCK_SHARING') {
            throw new ManagerError(e.code, `${e.message}: every sample would be stored twice, once in ${folder} and `
                + 'once in the library data beside it. To go on anyway, add --accept-double-space', e.details)
        }
        throw e
    }
}

/** Beside the config file, which is written last: the folder of a join that has begun, so that another one can tell of it. */
export const joinNote = (config: string): string => `${config}.joining`

/**
 * Removes the note if it is about this folder, and not about another join. It is only a hint, so one that is damaged or cannot be
 * removed stays and stops nothing: `join` tells of it.
 */
export async function dropJoinNote(config: string, folder: string): Promise<void> {
    const note = joinNote(config)
    try {
        const begun = await loadConfig(note)
        if (begun && await isSameFolder(begun.folder, folder)) {
            await rm(note, {force: true})
        }
    } catch (e) {
        if (!(e instanceof ManagerError) && errorCode(e) === undefined) {
            throw e
        }
    }
}

/** A library that this machine is set up for is no longer being joined, whatever was left of that. `sync` brings what lacks. */
export async function endJoin(config: string, layout: Layout): Promise<void> {
    await dropJoinNote(config, layout.folder)
    await dropJoining(layout)
}

/**
 * Writes down that this machine works with the library, unless another one was set up since `before` was read, which can be hours
 * ago. Gives the folder of that one, or null if there is none.
 */
export async function setUp(file: string, folder: string, before: LibraryConfig | null): Promise<string | null> {
    const now = await loadConfig(file)
    if (now && now.folder !== before?.folder && !await isSameFolder(now.folder, folder)) {
        return now.folder
    }
    await saveConfig(file, {version: 1, folder})
    return null
}

/** The library is there, but the machine works with another one. The command is last, to be copied. */
export function setUpMeanwhile(file: string, folder: string, other: string): ManagerError {
    return new ManagerError('ALREADY_EXISTS', `The library is ready in ${folder}. But meanwhile this machine was set up for another one, `
        + `${other}, as ${file} says, and that was left so. To use the new one too, set SAMPLE_LIBRARY_CONFIG to a different config file, `
        + `and then run: sample-library init ${shellWord(folder)}`, [folder, other])
}
