/**
 * Run by lock.test.ts in a process of its own, told what to do by lines on stdin.
 * "contend": says "up", tries for the lock when told, says "holding" or "locked", and releases when told.
 * Says "interrupted" on Ctrl-C and carries on.
 * "abandon": takes the lock for work that never ends and leaves nothing else to keep the process running.
 */
import {createInterface} from "node:readline"
import {ManagerError} from "@/manager/errors"
import {withLock} from "@/manager/lock"

const [mode, file] = process.argv.slice(2)

async function abandon(): Promise<void> {
    await withLock(file, 'abandoned work', () => {
        console.log('holding')
        return new Promise<void>(() => undefined)
    })
}

async function contend(): Promise<void> {
    const input = createInterface({input: process.stdin})
    const lines = input[Symbol.asyncIterator]()
    // As a program that finishes its work after Ctrl-C would.
    process.on('SIGINT', () => console.log('interrupted'))
    console.log('up')
    await lines.next()
    try {
        await withLock(file, 'contending', async () => {
            console.log('holding')
            await lines.next()
        })
    } catch (e) {
        if (!(e instanceof ManagerError && e.code === 'LOCKED')) {
            throw e
        }
        console.log('locked')
    }
    input.close()
}

(mode === 'abandon' ? abandon() : contend()).catch(e => {
    console.error(e)
    process.exitCode = 1
})
