/** What every command starts from. */
import path from "node:path"
import {statsIfAllowed} from "@/cli/args"
import {ManagerError} from "@/manager/errors"
import {configFile} from "@/manager/layout"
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
