/** What every command starts from. */
import path from "node:path"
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
