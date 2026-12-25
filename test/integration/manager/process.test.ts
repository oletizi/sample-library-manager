import fs from "node:fs"
import os from "node:os"
import path from "node:path"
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

    test('a missing program is TOOL_MISSING', async () => {
        await expect(runner.run('no-such-program-here', [])).rejects.toMatchObject({code: 'TOOL_MISSING'})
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
