/** Runs the scale measurement on a very small library, so that the script keeps working. */
import {execFile, spawn} from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {bytesOf, differences, invent, writeInvented} from "./invented"
import {syncDifference} from "./sync-pair"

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
function scale(args: readonly string[], interruptAt?: string, signal: NodeJS.Signals = 'SIGINT',
    env: NodeJS.ProcessEnv = {}, script = 'scale'): Promise<Run> {
    return new Promise((resolve, reject) => {
        const child = spawn('npm', ['run', '--silent', script, '--', ...args, '--dir', dir],
            {cwd: root, detached: true, env: {...process.env, ...env}})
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
        'move: plan', 'move: apply', 'compare after the move', 'undo: plan', 'undo: apply', 'compare after the undo', 'record one edit: plan', 'record one edit: apply',
        'log', 'log of one folder', 'restore to a new folder', 'check', 'compare the folder',
        'compare the restored folder', '150 samples alone: status', '150 samples with a skipped file beside each: status',
        '150 samples with a skipped file beside each: record one edit: apply', 'compare the skipped files']))
    expect(stdout).toContain('All comparisons passed')
    expect(fs.readdirSync(dir)).toEqual([])
}, 120000)

test('a small run of the merges times every step, compares both machines and removes its files', async () => {
    const {code, stdout, stderr} = await scale(['--count', '300'], undefined, 'SIGINT', {}, 'scale:merge')
    expect({code, stderr: code === 0 ? '' : stderr}).toEqual({code: 0, stderr: ''})
    const rows = stdout.split('\n').filter(line => line.startsWith('| ')).map(line => line.split('|')[1].trim())
    expect(rows).toEqual(expect.arrayContaining([
        'merge into the machine that moved the folder: receive', 'merge into the machine that moved the folder: mergeHistory',
        'compare with what was expected', 'merge the other way: mergeHistory', 'compare every record and entry of both',
        'ordinary change with 15 conflicts: edit one sample', 'look for problems in the journal', 'one-way merges: receive',
        'library: merge', 'library with 15 conflicts: status', 'library with 15 conflicts: check', 'compare the folder',
    ]))
    expect(stdout).toContain('All comparisons passed')
    expect(fs.readdirSync(dir)).toEqual([])
}, 180000)

test('a small run of syncing times every step, compares the machines and removes its files', async () => {
    const {code, stdout, stderr} = await scale(['--count', '300'], undefined, 'SIGINT', {}, 'scale:sync')
    expect({code, stderr: code === 0 ? '' : stderr}).toEqual({code: 0, stderr: ''})
    const rows = stdout.split('\n').filter(line => line.startsWith('| ')).map(line => line.split('|')[1].trim())
    expect(rows).toEqual(expect.arrayContaining([
        'sync with nothing to do', 'sync with nothing to do, with an archive', 'status, an archive known',
        'sync after the other machine moved 70%', 'compare the folder after that sync', 'sync that sends such a move',
        'the other machine takes that in with its own sync', 'join without audio', 'compare the samples after joining',
        'join, all audio fetched', 'join with --audio-from', 'compare the older copy',
        'release of 70%', 'status while that waits to go, 3 of 3', 'sync that lets go of 70%',
        'history of single changes: sync with nothing to do, holds 30%, 3 of 3', 'sync after the other machine moved 70%, holds 30%',
        'history with 70% moved there and back: status, holds all, 1 of 3', 'sync of histories that have parted, holds 30%, 3 of 3',
        'the next one, which sends that tenth and lets go of it', 'compare the folder of partial at the end',
    ]))
    expect(stdout).toContain('All comparisons passed')
    expect(fs.readdirSync(dir)).toEqual([])
}, 300000)

test('a part that the merge measurement does not have is a usage error', async () => {
    const {code, stderr} = await scale(['--part', 'nothing'], undefined, 'SIGINT', {}, 'scale:merge')
    expect(code).toBe(2)
    expect(stderr).toContain('one-way')
    expect(fs.readdirSync(dir)).toEqual([])
}, 60000)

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

test.each([
    ['an unknown option', () => ['--sise', '3'], 'sise'],
    ['--dir without a folder', () => ['--dir'], '--dir'],
    ['--dir naming no folder', () => ['--dir', path.join(dir, 'nowhere')], 'nowhere'],
])('%s is a usage error', async (_, args, named) => {
    // Not with scale(), which puts a --dir of its own last, where it wins.
    const {code, stderr} = await new Promise<{code: unknown; stderr: string}>(resolve => {
        execFile('npm', ['run', '--silent', 'scale', '--', '--count', '300', ...args()], {cwd: root},
            (error, _stdout, stderr) => resolve({code: error ? error.code : 0, stderr}))
    })
    expect(code).toBe(2)
    expect(stderr).toContain(named)
    expect(stderr).not.toMatch(/^\s+at /m)
}, 60000)

test.each(['SCALE_RUN_FOLDER', 'SCALE_PARENT_FOLDER'])('refuses to start with %s set from outside', async name => {
    const {code, stderr} = await scale(['--count', '300'], undefined, 'SIGINT', {[name]: dir})
    expect(code).toBe(2)
    expect(stderr).toContain(name)
    expect(fs.readdirSync(dir)).toEqual([])
}, 60000)

test('a sync that reached no machine is not as expected where one is known', () => {
    const report = {head: '', affected: 0, machines: [], missing: [], missingOldVersions: [], kept: [], damagedList: null, unrecorded: {files: [], unreadable: [], unsupported: [], problem: null}, released: {files: 0, bytes: 0}, stillLeaving: {files: 0, bytes: 0}, notConfirmed: [], notRemoved: [], unsettledRules: null}
    expect(syncDifference(report, 0, 0)).toBeNull()
    expect(syncDifference(report, 0, 1)).not.toBeNull()
})

describe('the comparison of a folder', () => {
    const expected = invent(1, 100)
    const [first] = expected.keys()
    let folder: string
    const at = (name: string): string => path.join(folder, name)

    beforeEach(async () => {
        folder = path.join(dir, 'Samples')
        fs.mkdirSync(folder)
        await writeInvented(folder, 1, expected, () => undefined)
    })

    const compare = (): Promise<string | null> => differences(folder, 1, expected)

    test('accepts the folder as it was written', async () => {
        expect(await compare()).toBeNull()
    })

    test('reports a changed file', async () => {
        fs.writeFileSync(at(first), bytesOf(1, 1000))
        expect(await compare()).toContain('other content')
    })

    test('reports a missing file', async () => {
        // One of several in its folder, which would otherwise be left empty and reported as that.
        const shared = [...expected.keys()].find(name => fs.readdirSync(at(path.dirname(name))).length > 1)
        if (shared === undefined) {
            throw new Error('No two invented files share a folder')
        }
        fs.rmSync(at(shared))
        expect(await compare()).toContain('not there: 1')
    })

    test('reports an extra file', async () => {
        fs.writeFileSync(at('extra.wav'), 'x')
        expect(await compare()).toContain('not wanted: 1 ["extra.wav"]')
    })

    test('passes over only the files that it is told to', async () => {
        fs.writeFileSync(at('kick.wav.asd'), 'x')
        const passing = (): Promise<string | null> => differences(folder, 1, expected, name => name.endsWith('.asd'))
        expect(await passing()).toBeNull()
        fs.writeFileSync(at('extra.wav'), 'x')
        expect(await passing()).toContain('not wanted: 1 ["extra.wav"]')
    })

    test('reports a link to the same bytes', async () => {
        const moved = path.join(dir, 'elsewhere.wav')
        fs.renameSync(at(first), moved)
        fs.symlinkSync(moved, at(first))
        expect(await compare()).toContain('neither a folder nor a plain file')
    })

    test('reports a folder that is left empty', async () => {
        fs.mkdirSync(at('Drum Machines/left over'))
        expect(await compare()).toContain('empty folder')
    })
})
