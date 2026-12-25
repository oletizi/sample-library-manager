/** Run by process.test.ts: opens files until none can be opened, then tries to run a program and to lock. */
import fs from "node:fs"
import {ManagerError} from "@/manager/errors"
import {withLock} from "@/manager/lock"
import {createCommandRunner} from "@/manager/process"

async function outcome(work: Promise<unknown>): Promise<string> {
    try {
        await work
        return 'done'
    } catch (e) {
        return e instanceof ManagerError ? e.code : String(e)
    }
}

async function main(): Promise<void> {
    const held: number[] = []
    try {
        for (;;) {
            held.push(fs.openSync('/dev/null', 'r'))
        }
    } catch {
        // None are left.
    }
    const ran = await outcome(createCommandRunner().run('/bin/cat', []))
    const locked = await outcome(withLock(process.argv[2], 'x', async () => undefined))
    held.forEach(fs.closeSync)
    console.log(`${ran} ${locked}`)
}

void main()
