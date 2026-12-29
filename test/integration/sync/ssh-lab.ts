/** A real sshd on loopback, run as this user, with keys of its own. Neither end reads or writes ~/.ssh. */
import {ChildProcess, execFileSync, spawn} from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

/** How long to wait for sshd to say that it listens. */
const START_MS = 20_000
const ATTEMPTS = 5

export interface SshLab {
    /** The command to give as `ssh` in the dependencies of a library or a link. */
    readonly ssh: readonly string[]
    /** The home folder of whoever logs in, empty at first. */
    readonly home: string
    /** Ends sshd, and removes what the lab has made. To be called in afterAll, also after a failure. A second call does nothing. */
    stop(): Promise<void>
}

/**
 * Addresses that lead nowhere, or not as they should. Every other address leads to the sshd of the lab, so each
 * machine in it can have a name of its own.
 */
export const NOT_KNOWN = 'stranger'         // we have never seen its key
export const OTHER_KEY = 'changed'          // it had another key before
export const NOT_LISTENING = 'closed'
export const NO_SUCH_HOST = 'unresolved'
export const NOT_LET_IN = 'locked-out'      // our key is not one that it accepts

export interface SshLabOptions {
    /** What the shell there prints before it runs a command. */
    readonly greeting?: string
    /** Where the lab makes its folder; the system's temporary folder if this is absent. */
    readonly parent?: string
}

function sshdProgram(): string {
    const dirs = [...(process.env.PATH ?? '').split(path.delimiter), '/usr/sbin', '/usr/local/sbin', '/sbin']
    const found = dirs.map(dir => path.join(dir, 'sshd')).find(file => path.isAbsolute(file) && fs.existsSync(file))
    if (found === undefined) {
        throw new Error('sshd is not installed, and these tests need it. On Linux, install the package openssh-server; '
            + 'no service has to run')
    }
    return found
}

/** A port that nothing listens on now. Another program can still take it before we do. */
async function freePort(): Promise<number> {
    const server = net.createServer()
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    await new Promise(resolve => server.close(resolve))
    if (address === null || typeof address === 'string') {
        throw new Error('There is no port to listen on')
    }
    return address.port
}

/**
 * Runs sshd until our end of its input closes, which happens even if this process is killed. Ends itself if sshd does.
 */
const WATCHED = '"$1" -D -e -f "$2" & server=$!; { cat > /dev/null; kill "$server" 2> /dev/null; } <&3 & '
    + 'exec 3<&-; wait "$server"'

/** Null if sshd could not have the port. */
async function startServer(program: string, config: string): Promise<ChildProcess | null> {
    const child = spawn('/bin/sh', ['-c', `exec 3<&0; ${WATCHED}`, 'sh', program, config], {stdio: ['pipe', 'ignore', 'pipe']})
    let said = ''
    const isListening = await new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.stdin?.end()
            reject(new Error(`sshd did not start within ${START_MS / 1000} s: ${said}`))
        }, START_MS)
        const settle = (listening: boolean): void => {
            clearTimeout(timer)
            resolve(listening)
        }
        child.once('error', reject)
        child.stderr?.on('data', chunk => {
            said += String(chunk)
            if (said.includes('Server listening on')) {
                settle(true)
            }
        })
        child.once('exit', () => settle(false))
    })
    if (isListening) {
        return child
    }
    child.stdin?.end()
    if (/cannot bind|address already in use/i.test(said)) {
        return null
    }
    throw new Error(`sshd ended at once: ${said}`)
}

async function stopServer(child: ChildProcess): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
        const ended = new Promise(resolve => child.once('exit', resolve))
        child.stdin?.end()
        await ended
    }
    child.stderr?.destroy()
}

export async function createSshLab({greeting, parent = os.tmpdir()}: SshLabOptions = {}): Promise<SshLab> {
    const program = sshdProgram()
    const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'ssh-lab-')))
    const at = (name: string): string => path.join(root, name)
    const write = (name: string, lines: readonly string[], mode = 0o600): void =>
        fs.writeFileSync(at(name), lines.map(line => `${line}\n`).join(''), {mode})
    const removeAll = (): void => fs.rmSync(root, {recursive: true, force: true})

    async function start(): Promise<{server: ChildProcess; port: number}> {
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const port = await freePort()
            write('sshd_config', [
                `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${at('host-key')}`, `AuthorizedKeysFile ${at('authorized')}`,
                'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
                'PidFile none', 'PermitUserRC no', 'PermitUserEnvironment no', 'UseDNS no', 'MaxStartups 100',
                // So that no startup file of whoever runs the tests takes part.
                `SetEnv HOME=${at('home')} ZDOTDIR=${at('home')} XDG_CONFIG_HOME=${at('home')}`,
                ...greeting === undefined ? [] : [`ForceCommand ${at('greet')}`],
            ])
            const server = await startServer(program, at('sshd_config'))
            if (server) {
                return {server, port}
            }
        }
        throw new Error(`sshd found no free port in ${ATTEMPTS} attempts`)
    }

    let server: ChildProcess | undefined
    try {
        fs.mkdirSync(at('home'))
        for (const name of ['key', 'host-key', 'other-key']) {
            execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'lab', '-f', at(name)])
        }
        const publicKey = (name: string): string => fs.readFileSync(at(`${name}.pub`), 'utf8').trim()
        write('authorized', [publicKey('key')])
        if (greeting !== undefined) {
            write('greeting', [greeting])
            write('greet', ['#!/bin/sh', `cat '${at('greeting')}'`, 'exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"'], 0o700)
        }
        const started = await start()
        const {port} = started
        server = started.server
        write('known', [`[127.0.0.1]:${port} ${publicKey('host-key')}`])
        write('known-before', [`[127.0.0.1]:${port} ${publicKey('other-key')}`])
        write('known-none', [])
        write('config', [
            // The first value that ssh finds counts.
            `Host ${NOT_KNOWN}`, `  UserKnownHostsFile ${at('known-none')}`,
            `Host ${OTHER_KEY}`, `  UserKnownHostsFile ${at('known-before')}`,
            `Host ${NOT_LISTENING}`, '  Port 1',
            // Not even a possible name, so that nobody is asked for it.
            `Host ${NO_SUCH_HOST}`, '  HostName no..such..host',
            // Of keys, ssh takes all that it finds.
            `Host ${NOT_LET_IN}`, `  IdentityFile ${at('other-key')}`,
            `Host * !${NOT_LET_IN}`, `  IdentityFile ${at('key')}`,
            'Host *', '  HostName 127.0.0.1', `  Port ${port}`, `  User ${os.userInfo().username}`,
            '  IdentitiesOnly yes', '  IdentityAgent none',
            `  UserKnownHostsFile ${at('known')}`, '  GlobalKnownHostsFile /dev/null', '  UpdateHostKeys no',
        ])
        return {
            ssh: ['ssh', '-F', at('config')], home: at('home'),
            async stop() {
                await stopServer(started.server)
                removeAll()
            },
        }
    } catch (e) {
        if (server) {
            await stopServer(server)
        }
        removeAll()
        throw e
    }
}
