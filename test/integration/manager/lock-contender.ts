/** Run by lock.test.ts: waits for the start time, then tries once for the lock and logs what it did. */
import {appendFileSync} from "node:fs"
import {setTimeout as sleep} from "node:timers/promises"
import {ManagerError} from "@/manager/errors"
import {withLock} from "@/manager/lock"

const [file, log, start] = process.argv.slice(2)

async function main(): Promise<void> {
    await sleep(Math.max(0, Number(start) - Date.now()))
    try {
        await withLock(file, 'contending', async () => {
            appendFileSync(log, `enter ${process.pid}\n`)
            await sleep(50)
            appendFileSync(log, `leave ${process.pid}\n`)
        })
    } catch (e) {
        if (!(e instanceof ManagerError && e.code === 'LOCKED')) {
            throw e
        }
    }
}

main().catch(e => {
    console.error(e)
    process.exitCode = 1
})
