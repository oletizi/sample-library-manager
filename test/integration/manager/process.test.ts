import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {pathToFileURL} from "node:url"
import {createCommandRunner} from "@/manager/process"

const runner = createCommandRunner()
const node = process.execPath

function script(code: string): string[] {
    return ['-e', code]
}

function* megabytes(count: number): Generator<Buffer> {
    for (let i = 0; i < count; i++) {
        yield Buffer.alloc(1024 * 1024, 'x')
    }
}

describe('command runner', () => {
    test('returns everything a slow reader was sent', async () => {
        const out = await runner.run(node, script('setTimeout(() => process.stdin.pipe(process.stdout), 100)'),
            {input: megabytes(8)})
        expect(out.length).toBe(8 * 1024 * 1024)
    })

    test('a non-zero exit is COMMAND_FAILED with stderr', async () => {
        await expect(runner.run(node, script('process.stderr.write("broken"); process.exit(3)')))
            .rejects.toMatchObject({code: 'COMMAND_FAILED', details: ['broken']})
    })

    test('a failure quotes only the start of long arguments, and keeps all of standard error', async () => {
        const args = Array.from({length: 100}, (_, i) => `argument-${i}-${'x'.repeat(1000)}`)
        const code = 'process.stderr.write("e".repeat(5000)); process.exit(3)'
        const failure = runner.run(node, [...script(code), ...args])
        await expect(failure).rejects.toMatchObject({code: 'COMMAND_FAILED', details: ['e'.repeat(5000)]})
        const message = await failure.catch((e: unknown) => e instanceof Error ? e.message : String(e))
        expect(message).toContain(`${node} -e`)
        expect(message).not.toContain('argument-1-')
        expect(String(message).length).toBeLessThan(node.length + 5000 + 300)
    })

    test.each([0, 1])('a child that exits %i without reading its input is COMMAND_FAILED', async status => {
        await expect(runner.run(node, script(`process.stderr.write("gone"); process.exit(${status})`),
            {input: megabytes(32)}))
            .rejects.toMatchObject({code: 'COMMAND_FAILED', details: ['gone']})
    })

    test('an input that throws rejects with its error and stops the child', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'))
        const marker = path.join(dir, 'finished')
        const failure = new Error('no more input')

        function* failing(): Generator<string> {
            yield 'some'
            throw failure
        }

        const code = `process.stdin.resume(); process.stdin.on('end', () => require('fs').writeFileSync(${JSON.stringify(marker)}, ''))`
        await expect(runner.run(node, script(code), {input: failing()})).rejects.toBe(failure)
        expect(fs.existsSync(marker)).toBe(false)
        fs.rmSync(dir, {recursive: true})
    })

    test.each(['stdout', 'stderr'])('a program that prints too much on %s is stopped, and what comes too late is dropped', async stream => {
        const endless = `const more = () => process.${stream}.write('x'.repeat(1000), more); more()`
        const failure = runner.run(node, script(endless), {maxOutput: 100_000})
        await expect(failure).rejects.toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('100000 bytes')})
        let kept = -1
        await expect(runner.run(node, script(endless), {
            maxOutput: 100_000, failure: ({stdout, stderr, isTooMuch}) => {
                kept = stdout.length + stderr.length
                return new Error(`too much: ${isTooMuch}`)
            },
        })).rejects.toThrow('too much: true')
        // What came before that is there.
        expect(kept).toBeGreaterThan(0)
        expect(kept).toBeLessThanOrEqual(100_000)
    })

    test.each([
        ['waits', 'setInterval(() => undefined, 1000)'],
        ['ignores being told to end', 'process.on("SIGTERM", () => undefined); setInterval(() => undefined, 1000)'],
        ['has started another that keeps its output open',
            'require("child_process").spawn("sleep", ["25"], {stdio: "inherit"}); setInterval(() => undefined, 1000)'],
    ])('a program that %s is stopped once its time is over', async (_, code) => {
        const begun = Date.now()
        let pid = 0
        const failure = runner.run(node, script(`process.stdout.write(String(process.pid)); ${code}`), {
            maxMs: 5000, failure: ({stdout, isTooLate}) => {
                pid = Number(stdout.toString())
                return new Error(`too late: ${isTooLate}`)
            },
        })
        await expect(failure).rejects.toThrow('too late: true')
        expect(Date.now() - begun).toBeLessThan(20_000)
        expect(pid).toBeGreaterThan(0)
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({code: 'ESRCH'}))
        await expect(runner.run(node, script(code), {maxMs: 300}))
            .rejects.toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('0.3 s')})
    })

    test('a program that says it gave up, but does not end, is stopped', async () => {
        const code = 'process.stderr.write("given "); setTimeout(() => process.stderr.write("up"), 200); setInterval(() => undefined, 1000)'
        await expect(runner.run(node, script(code), {stopAt: /given up/}))
            .rejects.toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('gave up'), details: ['given up']})
        expect(String(await runner.run(node, script('console.error("fine"); console.log("x")'), {stopAt: /given up/}))).toBe('x\n')
    })

    test('rsync gets none of the inherited RSYNC_ variables', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'))
        const rsync = path.join(dir, 'rsync')
        fs.writeFileSync(rsync, '#!/bin/sh\nexec env\n', {mode: 0o755})
        process.env.RSYNC_PROTECT_ARGS = '1'
        try {
            expect(String(await runner.run(rsync, []))).not.toContain('RSYNC_')
        } finally {
            delete process.env.RSYNC_PROTECT_ARGS
            fs.rmSync(dir, {recursive: true})
        }
    })

    test('a program that ends in time is not disturbed', async () => {
        expect(String(await runner.run(node, script('process.stdout.write("x")'), {maxMs: 25_000}))).toBe('x')
    })

    test('output up to the limit is returned', async () => {
        const out = await runner.run(node, script('process.stdout.write("x".repeat(1000))'), {maxOutput: 1000})
        expect(out.length).toBe(1000)
    })

    test('whoever runs a program can tell its failures apart', async () => {
        const failed = new Error('mine')
        await expect(runner.run(node, script('console.log("out"); console.error("err"); process.exitCode = 5'), {
            failure: ({status, stdout, stderr, isTooMuch}) => {
                expect([status, String(stdout), String(stderr), isTooMuch]).toEqual([5, 'out\n', 'err\n', false])
                return failed
            },
        })).rejects.toBe(failed)
    })

    test('a missing program is TOOL_MISSING', async () => {
        await expect(runner.run('no-such-program-here', [])).rejects.toMatchObject({code: 'TOOL_MISSING'})
    })

    test('too many arguments to start with is COMMAND_FAILED', async () => {
        await expect(runner.run(node, Array.from({length: 40}, () => 'x'.repeat(100 * 1024))))
            .rejects.toMatchObject({code: 'COMMAND_FAILED'})
    })

    test('with no file handles left, running and locking are COMMAND_FAILED', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'))
        try {
            // In a process of its own, whose limit is low and which may not raise it.
            const out = await runner.run('/bin/sh', ['-c', 'ulimit -n 256; exec "$0" "$@"', node,
                '--import', pathToFileURL(require.resolve('tsx')).href,
                path.join(__dirname, 'out-of-handles.ts'), path.join(dir, 'lock'),
            ], {env: {TSX_TSCONFIG_PATH: path.resolve(__dirname, '../../../tsconfig.json')}})
            expect(out.toString()).toBe('COMMAND_FAILED COMMAND_FAILED\n')
        } finally {
            fs.rmSync(dir, {recursive: true})
        }
    })

    test('a missing working folder is not reported as a missing tool', async () => {
        await expect(runner.run(node, script(''), {cwd: path.join(os.tmpdir(), 'no-such-folder-here', 'x')}))
            .rejects.toMatchObject({code: 'COMMAND_FAILED'})
    })

    test('git gets none of the inherited GIT_ variables and only the two required ones', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'))
        const saved = process.env.GIT_DIR
        process.env.GIT_DIR = path.join(dir, 'elsewhere')
        try {
            await runner.run('git', ['init', '--quiet'], {cwd: dir})
            const found = await runner.run('git', ['-c', 'alias.show-env=!env', 'show-env'], {cwd: dir})
            const names = found.toString().split('\n')
                .filter(line => /^(GIT_CONFIG_(GLOBAL|NOSYSTEM)|GIT_DIR=.*elsewhere|LC_ALL)/.test(line))
            expect(names.sort()).toEqual(['GIT_CONFIG_GLOBAL=/dev/null', 'GIT_CONFIG_NOSYSTEM=1', 'LC_ALL=C'])
            expect(fs.existsSync(path.join(dir, '.git'))).toBe(true)
        } finally {
            if (saved === undefined) {
                delete process.env.GIT_DIR
            } else {
                process.env.GIT_DIR = saved
            }
            fs.rmSync(dir, {recursive: true})
        }
    })
})
