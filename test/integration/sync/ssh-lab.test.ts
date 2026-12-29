import {spawn, spawnSync} from "node:child_process"
import {existsSync, readFileSync, rmSync} from "node:fs"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {pathToFileURL} from "node:url"
import {createSshLab} from "./ssh-lab"

/** How a login ends: 0, or 255 if there is no sshd. */
function login(ssh: readonly string[]): number | null {
    const [program, ...words] = ssh
    return spawnSync(program, [...words, '-o', 'BatchMode=yes', 'anyone', 'true'], {stdio: 'ignore'}).status
}

test('no sshd is left once the lab has been stopped, and nothing of its files', async () => {
    const lab = await createSshLab()
    try {
        expect(login(lab.ssh)).toBe(0)
        const [, port] = /^ *Port (\d{4,})$/m.exec(readFileSync(lab.ssh[2], 'utf8')) ?? []
        await lab.stop()
        expect(existsSync(path.dirname(lab.ssh[2]))).toBe(false)
        expect(spawnSync('ssh', ['-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'UserKnownHostsFile=/dev/null', '-o',
            'IdentityAgent=none', '-o', 'IdentityFile=/dev/null', '-p', port, '127.0.0.1', 'true'], {encoding: 'utf8'}).stderr)
            .toContain('Connection refused')
    } finally {
        await lab.stop()
    }
})

test('sshd ends by itself if the process that made the lab is killed', async () => {
    const owner = spawn(process.execPath,
        ['--import', pathToFileURL(require.resolve('tsx')).href, path.join(__dirname, 'ssh-lab-owner.ts')],
        {stdio: ['ignore', 'pipe', 'inherit']})
    const config = await new Promise<string>(resolve => owner.stdout.once('data', data => resolve(String(data).trim())))
    try {
        const ssh = ['ssh', '-F', config]
        expect(login(ssh)).toBe(0)
        owner.kill('SIGKILL')
        for (const end = Date.now() + 10_000; login(ssh) === 0 && Date.now() < end;) {
            await sleep(50)
        }
        expect(login(ssh)).toBe(255)
    } finally {
        owner.kill('SIGKILL')
        rmSync(path.dirname(config), {recursive: true, force: true})
    }
})
