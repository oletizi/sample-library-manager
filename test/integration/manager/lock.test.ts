import {execFile, spawnSync} from "node:child_process"
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {promisify} from "node:util"
import {withLock} from "@/manager/lock"

let root: string
let file: string

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'))
    file = path.join(root, 'lock')
})

afterEach(() => {
    fs.chmodSync(root, 0o700)
    fs.rmSync(root, {recursive: true, force: true})
})

/** The number of a process that has exited. */
function deadPid(): number {
    return spawnSync(process.execPath, ['-e', '']).pid
}

interface Held {
    pid: number
    host: string
    purpose: string
    token: string
    createdAt: number
}

function record(changes: Partial<Held> = {}): Held {
    return {
        pid: deadPid(), host: os.hostname(), purpose: 'an earlier run', token: randomUUID(),
        createdAt: Date.now(), ...changes,
    }
}

function put(target: string, held: Held): Held {
    fs.writeFileSync(target, JSON.stringify(held))
    return held
}

const run = (): Promise<number> => withLock(file, 'x', async () => 1)

test('holds a lock that says who holds it, and leaves nothing behind', async () => {
    await withLock(file, 'moving samples', async () => {
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
            pid: process.pid, host: os.hostname(), purpose: 'moving samples',
            token: expect.any(String), createdAt: expect.any(Number),
        })
        expect(fs.readdirSync(root)).toEqual(['lock'])
    })
    expect(fs.readdirSync(root)).toEqual([])
})

test('names the holder', async () => {
    await withLock(file, 'moving samples', async () => {
        await expect(run()).rejects.toMatchObject({code: 'LOCKED', message: expect.stringContaining('moving samples')})
        await expect(run()).rejects.toThrow(`process ${process.pid}`)
    })
})

test('takes over from a dead process', async () => {
    put(file, record())
    await expect(run()).resolves.toBe(1)
    expect(fs.readdirSync(root)).toEqual([])
})

test('releases after a failure', async () => {
    await expect(withLock(file, 'x', async () => {
        throw new Error('the work failed')
    })).rejects.toThrow('the work failed')
    await expect(run()).resolves.toBe(1)
})

test('leaves a lock that is no longer ours', async () => {
    const other = record({pid: process.pid})
    await withLock(file, 'x', async () => {
        put(file, other)
    })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(other)
})

test('keeps the work\'s error when release fails too', async () => {
    await expect(withLock(file, 'x', async () => {
        fs.chmodSync(root, 0o500)
        throw new Error('the work failed')
    })).rejects.toThrow('the work failed')
})

test('reports a release that fails after the work succeeded', async () => {
    await expect(withLock(file, 'x', async () => fs.chmodSync(root, 0o500))).rejects.toMatchObject({code: 'EACCES'})
})

test('never takes over from another host', async () => {
    const held = put(file, record({host: `not-${os.hostname()}`, createdAt: 0}))
    await expect(run()).rejects.toMatchObject({code: 'LOCKED', message: expect.stringContaining(file)})
    await expect(run()).rejects.toThrow(`process ${held.pid}`)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(held)
})

test.each([
    '', 'nonsense', 'null', '{}',
    JSON.stringify({pid: 1, host: 'h', purpose: 'p'}),
    JSON.stringify({pid: 0, host: os.hostname(), purpose: 'p', token: randomUUID(), createdAt: 0}),
    JSON.stringify({pid: -1, host: os.hostname(), purpose: 'p', token: randomUUID(), createdAt: 0}),
    JSON.stringify({pid: 1, host: os.hostname(), purpose: 'p', token: '../escape', createdAt: 0}),
])('never takes over a lock it cannot read: %j', async content => {
    fs.writeFileSync(file, content)
    await expect(run()).rejects.toMatchObject({code: 'LOCKED', message: expect.stringContaining(file)})
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
})

describe('a lock from before the machine started', () => {
    const system = {now: () => 1_000_000_000, uptime: () => 100}
    const started = 1_000_000_000 - 100_000

    test('is dead even if its process number is in use', async () => {
        put(file, record({pid: process.pid, createdAt: started - 60_000}))
        await expect(withLock(file, 'x', async () => 1, system)).resolves.toBe(1)
    })

    test('is not one made since the start', async () => {
        put(file, record({pid: process.pid, createdAt: started + 1_000}))
        await expect(withLock(file, 'x', async () => 1, system)).rejects.toMatchObject({code: 'LOCKED'})
    })

    test('is judged by the given clock when made', async () => {
        await withLock(file, 'x', async () => {
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).createdAt).toBe(1_000_000_000)
        }, system)
    })
})

test('does not remove a live lock put in place while the dead one was being judged', async () => {
    put(file, record())
    const live = record({pid: process.pid, purpose: 'the newcomer'})
    let replaced = false
    const system = {
        now: () => Date.now(),
        uptime: () => {
            if (!replaced) {
                replaced = true
                put(file, live)
            }
            return os.uptime()
        },
    }
    await expect(withLock(file, 'x', async () => 1, system)).rejects.toThrow('the newcomer')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(live)
    expect(fs.readdirSync(root)).toEqual(['lock'])
})

test('leaves a takeover to the live process that has claimed it', async () => {
    const held = put(file, record())
    put(`${file}.takeover-${held.token}`, record({pid: process.pid, purpose: 'taking over'}))
    await expect(run()).rejects.toThrow('taking over')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(held)
})

test('takes over when those taking over before it died too', async () => {
    const held = put(file, record())
    const first = put(`${file}.takeover-${held.token}`, record())
    put(`${file}.takeover-${first.token}`, record())
    await expect(run()).resolves.toBe(1)
    expect(fs.readdirSync(root)).toEqual([])
})

test('of many calls for one dead lock, exactly one holds it at a time', async () => {
    for (let round = 0; round < 40; round++) {
        put(file, record({pid: 2 ** 30}))
        let holding = 0
        let most = 0
        const results = await Promise.allSettled(Array.from({length: 8}, async (_, i) => {
            // Staggered, so that some arrive while the takeover is under way or done.
            await sleep((i * round) % 5)
            await withLock(file, 'x', async () => {
                most = Math.max(most, ++holding)
                await sleep(20)
                holding--
            })
        }))
        expect(most).toBe(1)
        for (const result of results) {
            if (result.status === 'rejected') {
                expect(result.reason).toMatchObject({code: 'LOCKED'})
            }
        }
        expect(fs.readdirSync(root)).toEqual([])
    }
})

test('of many processes for one dead lock, exactly one holds it at a time', async () => {
    const log = path.join(root, 'log')
    for (let round = 0; round < 3; round++) {
        put(file, record())
        fs.writeFileSync(log, '')
        const start = `${Date.now() + 1500}`
        await Promise.all(Array.from({length: 6}, () => promisify(execFile)(process.execPath,
            ['--import', 'tsx', path.join(__dirname, 'lock-contender.ts'), file, log, start])))
        const lines = fs.readFileSync(log, 'utf8').trim().split('\n')
        expect(lines.length).toBeGreaterThanOrEqual(2)
        for (let i = 0; i < lines.length; i += 2) {
            expect(lines[i]).toMatch(/^enter /)
            expect(lines[i + 1]).toBe(lines[i].replace('enter', 'leave'))
        }
        expect(fs.readdirSync(root)).toEqual(['log'])
    }
}, 60000)
