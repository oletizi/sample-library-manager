#!/usr/bin/env node
/** The only part of the command line that touches the process. */
import {createInterface} from "node:readline"
import {runCli} from "@/cli/commands"
import {runPeer} from "@/cli/peer-command"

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
    const words = process.argv.slice(2)
    const io = {out: writer(process.stdout), err: writer(process.stderr), env: process.env, cwd: process.cwd()}
    // Before anything else looks at the words: they come from another machine, and none of them is an option of ours.
    process.exitCode = words[0] === 'peer'
        ? await runPeer(words.slice(1), {...io, input: process.stdin})
        : await runCli(words, {...io, isErrTerminal: process.stderr.isTTY === true, confirm: process.stdin.isTTY && process.stdout.isTTY ? ask : null})
}

void main()
