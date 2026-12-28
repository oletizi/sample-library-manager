/** A temporary place to run the command line in, with a config file of its own. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {runCli} from "@/cli/commands"
import {LibraryDeps} from "@/manager/sample-library"
import {filesIn} from "../manager/library-lab"

export interface Ran {
    readonly code: number
    readonly out: string
    readonly err: string
    readonly questions: readonly string[]
}

export interface RunOptions {
    readonly cwd?: string
    /** The answer to a question; without it there is no terminal to ask on. */
    readonly answer?: boolean
    readonly env?: NodeJS.ProcessEnv
    readonly deps?: LibraryDeps
    readonly isErrTerminal?: boolean
}

export async function run(argv: readonly string[], env: NodeJS.ProcessEnv, options: RunOptions = {}): Promise<Ran> {
    const used = options.env ?? env
    if (!used.SAMPLE_LIBRARY_CONFIG) {
        throw new Error('A test must set SAMPLE_LIBRARY_CONFIG, or it would use the real config file')
    }
    const out: string[] = []
    const err: string[] = []
    const questions: string[] = []
    const {answer} = options
    const code = await runCli(argv, {
        out: line => out.push(line),
        err: line => err.push(line),
        isErrTerminal: options.isErrTerminal ?? false,
        confirm: answer === undefined ? null : async question => {
            questions.push(question)
            return answer
        },
        env: used,
        cwd: options.cwd ?? path.dirname(used.SAMPLE_LIBRARY_CONFIG),
    }, options.deps)
    return {code, out: out.join('\n'), err: err.join('\n'), questions}
}

export interface CliLab {
    /** The temporary folder that holds everything, by its real path. */
    readonly root: string
    readonly folder: string
    readonly config: string
    readonly env: NodeJS.ProcessEnv
    /** Writes a file, below the root, that was modified long enough ago to be settled. */
    write(name: string, content: string): string
    /** Every file in the sample folder with its content. */
    snapshot(): Record<string, string>
    cli(...argv: string[]): Promise<Ran>
    /** Runs a command that must succeed and returns what it printed. */
    ok(...argv: string[]): Promise<string>
    /** Writes the files into the sample folder and runs init. */
    init(files: Record<string, string>): Promise<void>
    cleanUp(): void
}

export function createCliLab(): CliLab {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-')))
    const folder = path.join(root, 'Samples')
    const config = path.join(root, 'config.json')
    const env: NodeJS.ProcessEnv = {SAMPLE_LIBRARY_CONFIG: config, HOME: root}
    fs.mkdirSync(folder)
    let seconds = Date.parse('2026-01-01T00:00:00Z') / 1000

    function write(name: string, content: string): string {
        const file = path.join(root, name)
        fs.mkdirSync(path.dirname(file), {recursive: true})
        fs.writeFileSync(file, content)
        seconds++
        fs.utimesSync(file, seconds, seconds)
        return file
    }

    const cli = (...argv: string[]): Promise<Ran> => run(argv, env)
    const ok = async (...argv: string[]): Promise<string> => {
        const {code, out, err} = await cli(...argv)
        if (code !== 0) {
            throw new Error(`${argv.join(' ')} exited ${code}: ${out}\n${err}`)
        }
        return out
    }

    return {
        root, folder, config, env, write, cli, ok,
        snapshot: () => filesIn(folder),
        init: async files => {
            Object.entries(files).forEach(([name, content]) => write(path.join('Samples', name), content))
            await ok('init', folder, '--accept-double-space')
        },
        cleanUp: () => fs.rmSync(root, {recursive: true, force: true}),
    }
}
