import {ChildProcessWithoutNullStreams, execFileSync, spawn} from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {createInterface} from "node:readline"
import {setTimeout as sleep} from "node:timers/promises"
import {pathToFileURL} from "node:url"
import {withLock} from "@/manager/lock"

const linuxOnly = process.platform === 'linux' ? test : test.skip

let root: string
let file: string
const children: ChildProcessWithoutNullStreams[] = []

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'))
    file = path.join(root, 'lock')
})

afterEach(() => {
    for (const child of children.splice(0)) {
        child.kill('SIGKILL')
    }
    fs.rmSync(root, {recursive: true, force: true})
})

interface Contender {
    readonly child: ChildProcessWithoutNullStreams
    /** The next line it says; fails if it ends instead. */
    said(): Promise<string>
    tell(): void
    readonly ended: Promise<number | null>
}

function contender(mode: 'contend' | 'abandon', lockFile = file, ownGroup = false): Contender {
    const child = spawn(process.execPath, [
        '--import', pathToFileURL(require.resolve('tsx')).href,
        path.join(__dirname, 'lock-contender.ts'), mode, lockFile,
    ], {cwd: root, detached: ownGroup, env: {...process.env, TSX_TSCONFIG_PATH: path.resolve(__dirname, '../../../tsconfig.json')}})
    children.push(child)
    let stderr = ''
    child.stderr.on('data', data => stderr += data)
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]()
    return {
        child,
        said: async () => {
            const line = await lines.next()
            if (line.done) {
                throw new Error(`The contender ended: ${stderr}`)
            }
            return line.value
        },
        tell: () => void child.stdin.write('go\n'),
        ended: new Promise(resolve => child.on('close', resolve)),
    }
}

/** A contender that holds the lock. */
async function holder(lockFile = file, ownGroup = false): Promise<Contender> {
    const other = contender('contend', lockFile, ownGroup)
    expect(await other.said()).toBe('up')
    other.tell()
    expect(await other.said()).toBe('holding')
    return other
}

const run = (lockFile = file): Promise<number> => withLock(lockFile, 'x', async () => 1)

/** The system frees the lock of a dead process when its holder has seen the pipe close. */
async function freed(): Promise<number> {
    const deadline = Date.now() + 5000
    for (;;) {
        try {
            return await run()
        } catch (e) {
            if (Date.now() > deadline) {
                throw e
            }
            await sleep(5)
        }
    }
}

test('returns what the work returns, and keeps the lock file', async () => {
    await expect(withLock(file, 'moving samples', async () => {
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({pid: process.pid, purpose: 'moving samples'})
        return 7
    })).resolves.toBe(7)
    expect(fs.readdirSync(root)).toEqual(['lock'])
})

test('writes into the lock file without replacing it', async () => {
    fs.writeFileSync(file, '')
    const inode = fs.statSync(file).ino
    await run()
    expect(fs.statSync(file).ino).toBe(inode)
})

test('names the holder\'s purpose and process, and does not run the work', async () => {
    let ran = false
    await withLock(file, 'moving samples', async () => {
        await expect(withLock(file, 'x', async () => ran = true)).rejects.toMatchObject({
            code: 'LOCKED', message: expect.stringContaining(`moving samples (process ${process.pid})`),
        })
    })
    expect(ran).toBe(false)
})

test.each(['', 'nonsense', '{"pid":"1"}'])('says the library is in use when the lock file holds %j', async text => {
    await withLock(file, 'x', async () => {
        fs.writeFileSync(file, text)
        await expect(run()).rejects.toMatchObject({
            code: 'LOCKED', message: `The library is in use. Lock file: ${file}`,
        })
    })
})

test.each(['', 'nonsense', '{"pid":1,"host":"elsewhere","purpose":"p"}'])(
    'a leftover lock file holding %j does not block', async text => {
        fs.writeFileSync(file, text)
        await expect(run()).resolves.toBe(1)
    })

test('releases after the work throws, and throws the work\'s error', async () => {
    await expect(withLock(file, 'x', async () => {
        throw new Error('the work failed')
    })).rejects.toThrow('the work failed')
    await expect(run()).resolves.toBe(1)
})

/** Kills the program holding the lock for this process. */
function killHolder(): void {
    const pids = execFileSync('pgrep', ['-f', file], {encoding: 'utf8'}).trim().split('\n')
    expect(pids).toHaveLength(1)
    process.kill(Number(pids[0]), 'SIGKILL')
}

test('lets the work finish when the lock is lost, then says so', async () => {
    let finished = false
    await expect(withLock(file, 'x', async () => {
        killHolder()
        await sleep(20)
        finished = true
    })).rejects.toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('lock was lost')})
    expect(finished).toBe(true)
    await expect(run()).resolves.toBe(1)
})

test('says the lock was lost even if the work ends before the loss is seen', async () => {
    await expect(withLock(file, 'x', async () => killHolder())).rejects.toThrow('lock was lost')
})

test('the work\'s error wins over a lost lock', async () => {
    await expect(withLock(file, 'x', async () => {
        killHolder()
        throw new Error('the work failed')
    })).rejects.toThrow('the work failed')
})

test('a lock that cannot be made is a failed command', async () => {
    await expect(run(path.join(root, 'none', 'lock'))).rejects.toMatchObject({code: 'COMMAND_FAILED'})
})

linuxOnly('a missing flock is a missing tool', async () => {
    const before = process.env.PATH
    process.env.PATH = root
    try {
        await expect(run()).rejects.toMatchObject({code: 'TOOL_MISSING'})
    } finally {
        process.env.PATH = before
    }
})

test.each(['a lock with spaces', `it's a "lock" $HOME;`, '-n'])('works with the file name %j', async name => {
    const odd = path.join(root, name)
    await withLock(odd, 'x', async () => {
        await expect(run(odd)).rejects.toMatchObject({code: 'LOCKED'})
    })
    expect(fs.existsSync(odd)).toBe(true)
})

test('takes a file name that looks like an option', async () => {
    const other = await holder('-k')
    await expect(run(path.join(root, '-k'))).rejects.toMatchObject({code: 'LOCKED'})
    other.tell()
    expect(await other.ended).toBe(0)
})

test('is freed when the process holding it is killed', async () => {
    const other = await holder()
    await expect(run()).rejects.toThrow(`contending (process ${other.child.pid})`)
    other.child.kill('SIGKILL')
    await other.ended
    await expect(freed()).resolves.toBe(1)
})

test('stays held when Ctrl-C reaches the process and its group', async () => {
    const other = await holder(file, true)
    const group = other.child.pid
    if (group === undefined) {
        throw new Error('The contender has no process number')
    }
    process.kill(-group, 'SIGINT')
    expect(await other.said()).toBe('interrupted')
    await expect(run()).rejects.toMatchObject({code: 'LOCKED'})
    other.tell()
    expect(await other.ended).toBe(0)
})

test('does not keep a process running that has nothing left to do', async () => {
    const other = contender('abandon')
    expect(await other.said()).toBe('holding')
    await other.ended
    await expect(freed()).resolves.toBe(1)
})

test('of many processes, one at a time holds it', async () => {
    for (let round = 0; round < 3; round++) {
        const all = Array.from({length: 8}, () => contender('contend'))
        await Promise.all(all.map(async c => expect(await c.said()).toBe('up')))
        all.forEach(c => c.tell())
        // Every one has answered while the winner still holds the lock.
        const answers = await Promise.all(all.map(c => c.said()))
        expect(answers.filter(a => a === 'holding')).toHaveLength(1)
        expect(answers.filter(a => a === 'locked')).toHaveLength(7)
        all[answers.indexOf('holding')].tell()
        expect(await Promise.all(all.map(c => c.ended))).toEqual(all.map(() => 0))
    }
}, 60000)

test('of many calls taking turns, never two hold it at once', async () => {
    let holding = 0
    let most = 0
    let held = 0
    await Promise.all(Array.from({length: 8}, async () => {
        for (let turn = 0; turn < 15; turn++) {
            try {
                await withLock(file, 'x', async () => {
                    most = Math.max(most, ++holding)
                    held++
                    await sleep(1)
                    holding--
                })
            } catch (e) {
                expect(e).toMatchObject({code: 'LOCKED'})
            }
        }
    }))
    expect(most).toBe(1)
    expect(held).toBeGreaterThan(1)
})
