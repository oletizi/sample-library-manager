/** Runs the scale measurement on a very small library, so that the script keeps working. */
import {spawn} from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(__dirname, '../..')

let dir: string
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scale-test-'))
})
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}))

interface Run {
    readonly code: number | null
    readonly stdout: string
    readonly stderr: string
}

/** Runs the script in a process group of its own, which is signalled once the progress says `interruptAt`. */
function scale(args: readonly string[], interruptAt?: string, signal: NodeJS.Signals = 'SIGINT'): Promise<Run> {
    return new Promise((resolve, reject) => {
        const child = spawn('npm', ['run', '--silent', 'scale', '--', ...args, '--dir', dir],
            {cwd: root, detached: true})
        let stdout = ''
        let stderr = ''
        let isInterrupted = false
        child.stdout.on('data', data => stdout += String(data))
        child.stderr.on('data', data => {
            stderr += String(data)
            if (interruptAt && !isInterrupted && child.pid && stderr.includes(interruptAt)) {
                isInterrupted = true
                process.kill(-child.pid, signal)
            }
        })
        child.on('error', reject)
        child.on('close', code => resolve({code, stdout, stderr}))
    })
}

test('a small run times every step, verifies the folder and removes its files', async () => {
    const {code, stdout, stderr} = await scale(['--count', '300'])
    expect({code, stderr: code === 0 ? '' : stderr}).toEqual({code: 0, stderr: ''})
    const rows = stdout.split('\n').filter(line => line.startsWith('| ')).map(line => line.split('|')[1].trim())
    expect(rows).toEqual(expect.arrayContaining(['init', 'open', 'status, nothing changed', 'list', 'find',
        'move: plan', 'move: apply', 'undo: plan', 'undo: apply', 'record one edit: plan', 'record one edit: apply',
        'log', 'log of one folder', 'restore to a new folder', 'check', 'compare the folder',
        'compare the restored folder']))
    expect(stdout).toContain('All comparisons passed')
    expect(fs.readdirSync(dir)).toEqual([])
}, 120000)

// SIGINT is what Ctrl-C sends. SIGKILL gives the script no chance to do anything itself.
test.each(['SIGINT', 'SIGKILL'] as const)('a run stopped by %s removes its files', async signal => {
    const {code, stdout, stderr} = await scale(['--count', '3000'], 'init...', signal)
    expect(stderr).toContain('init...')
    expect(code).not.toBe(0)
    expect(stdout).not.toContain('All comparisons passed')
    expect(fs.readdirSync(dir)).toEqual([])
}, 120000)

test('refuses to start without enough free space', async () => {
    const {code, stderr} = await scale(['--count', '1000000000'])
    expect(code).toBe(2)
    expect(stderr).toContain('Not enough free space')
    expect(fs.readdirSync(dir)).toEqual([])
}, 60000)
