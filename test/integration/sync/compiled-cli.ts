/** The command line as it is compiled from the present code. `dist/` is not used, since it may be of older code. */
import {execFile} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {promisify} from "node:util"
import {errorCode} from "@/manager/files"

const project = path.resolve(__dirname, '../../..')
const exec = promisify(execFile)
/** Far longer than compiling takes, also on a busy computer. */
const LONGEST_MS = 150_000

function runFolder(): string {
    const dir = process.env.SAMPLE_LIBRARY_TEST_RUN
    if (!dir) {
        throw new Error('SAMPLE_LIBRARY_TEST_RUN is not set: jest has to run test/global-setup.ts')
    }
    return dir
}

/** Compiles into a folder that is there and empty, and gives the path of main.js. */
export async function compileCli(to: string): Promise<string> {
    const tool = async (name: string, ...args: string[]): Promise<void> => {
        const words = [path.join(project, 'node_modules', name), '-p', 'tsconfig.build.json', '--outDir', path.join(to, 'dist')]
        await exec(process.execPath, [...words, ...args], {cwd: project}).catch((error: unknown) => {
            // tsc tells what is wrong on its standard output.
            const said = typeof error === 'object' && error !== null && 'stdout' in error ? String(error.stdout) : ''
            throw new Error(`Could not compile the command line: ${String(error)}\n${said}`)
        })
    }
    await tool('typescript/bin/tsc', '--declaration', 'false')
    await tool('tsc-alias/dist/bin/index.js')
    // What the compiled program looks for around itself.
    fs.symlinkSync(path.join(project, 'node_modules'), path.join(to, 'node_modules'))
    fs.copyFileSync(path.join(project, 'package.json'), path.join(to, 'package.json'))
    const main = path.join(to, 'dist', 'cli', 'main.js')
    fs.chmodSync(main, 0o755)
    return main
}

/**
 * The path of the compiled main.js. The first worker that asks compiles; the others wait for it, and all of them get
 * the same. It appears under its name only when it is whole.
 */
export async function compiledCli(): Promise<string> {
    const [made, partial, failed] = ['cli', 'cli-partial', 'cli-failed'].map(name => path.join(runFolder(), name))
    const main = path.join(made, 'dist', 'cli', 'main.js')
    if (fs.existsSync(made)) {
        return main
    }
    try {
        fs.mkdirSync(partial)
    } catch (e) {
        if (errorCode(e) !== 'EEXIST') {
            throw e
        }
        for (const end = Date.now() + LONGEST_MS; !fs.existsSync(made); await sleep(50)) {
            if (fs.existsSync(failed)) {
                throw new Error('Another worker could not compile the command line; its test tells why')
            }
            if (Date.now() > end) {
                throw new Error(`Another worker has not compiled the command line within ${LONGEST_MS / 1000} s`)
            }
        }
        return main
    }
    // The folder is free again once it is renamed, so a worker that looked just before that can get here.
    if (fs.existsSync(made)) {
        fs.rmdirSync(partial)
        return main
    }
    try {
        await compileCli(partial)
        fs.renameSync(partial, made)
    } catch (e) {
        fs.writeFileSync(failed, '')
        throw e
    }
    return main
}
