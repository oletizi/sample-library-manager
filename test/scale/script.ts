/** What the measuring scripts have in common: their options, and that each works in a new folder and removes it. */
import {stat, statfs} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {parseArgs} from "node:util"
import {say} from "./report"
import {cleanUpAfter, role, runAndCleanUp} from "./workspace"

/** Why a script does not start. */
class Refusal extends Error {}

export interface Options {
    readonly count: number
    readonly seed: number
    readonly parent: string
    /** The only part to do; all if none is named. */
    readonly part?: string
}

export interface Script {
    /** The file that is run. */
    readonly script: string
    readonly args: readonly string[]
    /** What --part can name. */
    readonly parts?: readonly string[]
    /** How much free space so many samples need. */
    neededBytes(count: number): number
    /** Does everything, in this folder. */
    measure(folder: string, options: Options): Promise<void>
}

function wholeNumber(name: string, value: string, least: number): number {
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < least) {
        throw new Refusal(`--${name} must be a whole number of at least ${least}, not ${JSON.stringify(value)}`)
    }
    return number
}

function given(args: readonly string[]) {
    try {
        return parseArgs({args: [...args], options: {
            count: {type: 'string'}, seed: {type: 'string'}, dir: {type: 'string'}, part: {type: 'string'},
        }})
    } catch (e) {
        throw e instanceof TypeError ? new Refusal(e.message) : e
    }
}

function options(args: readonly string[], parts: readonly string[]): Options {
    const {values} = given(args)
    if (values.part !== undefined && !parts.includes(values.part)) {
        const known = parts.length === 0 ? '' : `, only ${parts.join(', ')}`
        throw new Refusal(`There is no part ${JSON.stringify(values.part)} here${known}`)
    }
    return {
        // Fewer would leave some of the folders out.
        count: wholeNumber('count', values.count ?? '20000', 100),
        seed: wholeNumber('seed', values.seed ?? '1', 0),
        parent: path.resolve(values.dir ?? os.tmpdir()),
        ...values.part === undefined ? {} : {part: values.part},
    }
}

async function requireSpace({count, parent}: Options, needed: number): Promise<void> {
    if (!(await stat(parent).catch(() => null))?.isDirectory()) {
        throw new Refusal(`--dir must name a folder, and there is none at ${parent}`)
    }
    const {bavail, bsize} = await statfs(parent)
    if (bavail * bsize < needed) {
        const inGb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`
        throw new Refusal(`Not enough free space: ${count} files need ${inGb(needed)} free, and there are `
            + inGb(bavail * bsize))
    }
}

async function start({script, args, parts = [], neededBytes, measure}: Script): Promise<void> {
    const chosen = options(args, parts)
    const part = role()
    if (part.kind === 'refused') {
        throw new Refusal(`${part.variable} is for the script's own use: unset it`)
    } else if (part.kind === 'run') {
        await measure(part.folder, chosen)
    } else if (part.kind === 'cleaner') {
        process.exitCode = await cleanUpAfter(part.parent, script, args)
    } else {
        await requireSpace(chosen, neededBytes(chosen.count))
        process.exitCode = await runAndCleanUp(chosen.parent, script, args)
    }
}

/** Runs the script. The exit code is 1 if anything is not as expected, and 2 if it does not start. */
export async function runScript(script: Script): Promise<void> {
    try {
        await start(script)
    } catch (error) {
        say(error instanceof Refusal ? error.message : `Failed: ${error instanceof Error ? error.stack : String(error)}`)
        process.exitCode = error instanceof Refusal ? 2 : 1
    }
}
