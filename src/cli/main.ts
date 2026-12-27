#!/usr/bin/env node
/** The only part of the command line that touches the process. */
import {createInterface} from "node:readline"
import {runCli} from "@/cli/commands"

/** What writing says once the reader has gone: a shell's pipe, or the socket that Node makes for a child. */
const GONE: readonly unknown[] = ['EPIPE', 'ENOTCONN', 'ECONNRESET']

/** A closed pipe, as in `sample-library ls | head`, ends the output but not the work that is being done. */
function writer(stream: NodeJS.WriteStream): (line: string) => void {
    let isClosed = false
    stream.on('error', error => {
        if (!('code' in error) || !GONE.includes(error.code)) {
            throw error
        }
        isClosed = true
    })
    return line => {
        if (!isClosed) {
            stream.write(`${line}\n`)
        }
    }
}

function ask(question: string): Promise<boolean> {
    const terminal = createInterface({input: process.stdin, output: process.stdout})
    return new Promise(resolve => {
        // Ctrl-C and Ctrl-D close without an answer, which is no.
        terminal.once('close', () => resolve(false))
        terminal.question(`${question} [y/N] `, answer => {
            resolve(/^y(es)?$/i.test(answer.trim()))
            terminal.close()
        })
    })
}

async function main(): Promise<void> {
    process.exitCode = await runCli(process.argv.slice(2), {
        out: writer(process.stdout),
        err: writer(process.stderr),
        confirm: process.stdin.isTTY && process.stdout.isTTY ? ask : null,
        env: process.env,
        cwd: process.cwd(),
    })
}

void main()
