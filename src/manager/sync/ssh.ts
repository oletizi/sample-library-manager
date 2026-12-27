/** Running our program on another machine, and telling what went wrong if it did not answer. */
import {shellWord} from "@/manager/addresses"
import {isErrorCode, ManagerError} from "@/manager/errors"
import {CommandRunner, FailedRun} from "@/manager/process"
import {PeerAddress} from "@/manager/sync/types"
import {isErrorAnswer} from "@/manager/sync/wire"

/** What every connection has. Ports, users and keys belong in the owner's SSH config. */
const OPTIONS = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=10', 'ServerAliveInterval=15',
    'ServerAliveCountMax=4', 'ClearAllForwardings=yes']

/** Ssh exits so when it fails itself, and a shell when it does not find the program. */
const SSH_FAILED = 255
const NO_PROGRAM = 127

/** How much of what the other side printed is quoted in a message, and how much is kept in the details. */
const QUOTED_LIMIT = 200
const DETAIL_LIMIT = 16 * 1024

/** What is said if Node is not found, by a shell or by `env`, whether it was looked for by its name or with a path. */
const NO_NODE = /(?:^|[\s'‘"/])node['’"]?:.*(?:not found|no such file)|(?:not found|unknown command): node\s*$/im
/** What names the cause among the lines that a failing program prints. */
const TELLING = /error|cannot|could not|not found|no such|denied|refused|timed out/i

const PROGRAM_ADVICE = 'If that is not how sample-library starts there, give the command that starts it with --program'

/** The words that connect, for whoever adds an address and a command: the options are the same for all. */
export function sshWords(ssh: readonly string[]): readonly string[] {
    return [...ssh, '-T', ...OPTIONS.flatMap(option => ['-o', option])]
}

export interface Question {
    /** What to ask our program there. */
    readonly words: readonly string[]
    readonly input?: Iterable<string>
    /** The other side is cut off once it has printed more bytes than this. */
    readonly maxAnswer: number
}

const linesOf = (text: string): readonly string[] => text.split(/[\r\n]+/).filter(line => line.trim() !== '')

function cut(text: string): string {
    return text.length <= QUOTED_LIMIT ? text : `${text.slice(0, QUOTED_LIMIT)}...`
}

function parsed(text: string): unknown {
    try {
        return JSON.parse(text)
    } catch {
        return undefined
    }
}

/** The one line that tells most. */
function gist(said: string): string | null {
    const lines = linesOf(said)
    const line = lines.find(each => TELLING.test(each)) ?? lines[lines.length - 1]
    return line === undefined ? null : cut(line.trim())
}

function peerFailed(message: string, details: readonly string[] = []): ManagerError {
    return new ManagerError('PEER_FAILED', message, details.filter(detail => detail !== ''))
}

export function badAnswer({address}: PeerAddress, printed: string): ManagerError {
    const [first] = linesOf(printed)
    return peerFailed(`${address} did not answer as sample-library does: it printed `
        + `${first === undefined ? 'nothing' : JSON.stringify(cut(first))}. ${PROGRAM_ADVICE}. If it is, see that both machines `
        + 'have the same version, and that the shell there prints nothing when a command logs in')
}

/**
 * The value that was printed; undefined if there is none. Text beside it is refused, even though the value could be found
 * in it: what a startup file prints would also be in the way of git and rsync.
 */
function valueIn(peer: PeerAddress, printed: string): unknown {
    const value = parsed(printed)
    if (value !== undefined) {
        return value
    }
    const isValue = (line: string): boolean => {
        const found = parsed(line)
        return typeof found === 'object' && found !== null
    }
    const lines = linesOf(printed)
    const other = lines.find(line => !isValue(line))
    if (other !== undefined && lines.some(isValue)) {
        throw peerFailed(`The shell on ${peer.address} printed text of its own beside the answer, and that is in the way. The `
            + `first line of it is ${JSON.stringify(cut(other))}. It comes from a file that the shell there runs at each login, `
            + 'such as ~/.bashrc or ~/.zshenv. Change that file so that it prints only in a terminal')
    }
    return undefined
}

/** An error that our program there told of. */
function toldBy({address}: PeerAddress, value: unknown): ManagerError | null {
    if (!isErrorAnswer(value)) {
        return null
    }
    const {code, message, details} = value.error
    return isErrorCode(code) ? new ManagerError(code, `On ${address}: ${message}`, details)
        : new ManagerError('PEER_FAILED', `On ${address}: ${message} (${code})`, details)
}

function unreachable({address}: PeerAddress, said: string): ManagerError {
    const login = `ssh ${address}`
    const because = (message: string): ManagerError =>
        new ManagerError('UNREACHABLE', message, said === '' ? [] : [said])
    if (said.includes('IDENTIFICATION HAS CHANGED')) {
        return because(`${address} shows a key that is not the one that it had before. Either that machine was set up again, or `
            + 'another one answers in its place. Nothing was sent. Find out which it is before you replace the old key; this '
            + `tells where that is: ${login}`)
    }
    if (said.includes('Host key verification failed')) {
        return because(`The key of ${address} is not known here, so nobody can tell whether the right machine answers. Log in once `
            + `with: ${login}. Compare the key that it shows with the one of that machine before you accept it, then try again`)
    }
    if (/Permission denied \(|Too many authentication failures/.test(said)) {
        return because(`${address} did not let this machine log in. That has to work with a key, as no password can be typed here. `
            + `Set one up (ssh-copy-id does that) and, if it has a passphrase, add it with ssh-add. This must then work without `
            + `a question: ${login}`)
    }
    return because(`No connection to ${address}, or it broke: ${gist(said) ?? 'ssh does not say why'}. Check that the machine is `
        + `on and in the network, and that this works: ${login}`)
}

function failureOf(peer: PeerAddress, command: string, {status, stdout, stderr, isTooMuch}: FailedRun): ManagerError {
    const {address, program} = peer
    const said = stderr.subarray(-DETAIL_LIMIT).toString()
    const printed = stdout.toString()
    if (isTooMuch) {
        const [first = ''] = linesOf(printed === '' ? stderr.toString() : printed)
        return peerFailed(`${address} printed far more than an answer, such as ${JSON.stringify(cut(first))}, and was cut off. `
            + `It was asked with: ${command}. ${PROGRAM_ADVICE}`)
    }
    // If a signal ended ssh, the connection is gone too.
    if (status === SSH_FAILED || status === null) {
        return unreachable(peer, said)
    }
    if (status === NO_PROGRAM && NO_NODE.test(said)) {
        // All that is known is where the program is said to be.
        const script = program.split(' ').filter(word => word.endsWith('.js')).pop() ?? '/srv/app/dist/cli/main.js'
        return peerFailed(`Commands that log in on ${address} do not find Node there, so this failed: ${command}. Give the full `
            + `paths of both, such as: --program "/opt/node/bin/node ${script}". In a terminal there, this tells where Node is: `
            + 'command -v node', [said])
    }
    if (status === NO_PROGRAM) {
        return peerFailed(`This was not found on ${address}: ${command}. Commands that log in find less there than a terminal `
            + 'does. Install sample-library on that machine if it is not there, and give the full path of it with --program', [said])
    }
    const told = toldBy(peer, valueIn(peer, printed))
    if (told) {
        return told
    }
    const reason = gist(said) ?? gist(printed)
    return peerFailed(`This failed on ${address} (exit code ${status}): ${command}${reason === null ? '' : `. It said: ${reason}`}. `
        + PROGRAM_ADVICE, [said])
}

/**
 * Asks our program on another machine, and returns the one JSON value that it printed, whose form nobody has checked yet.
 * No connection is UNREACHABLE. An error of our program there is thrown as it told it, with the machine named. Anything
 * else that is not an answer is PEER_FAILED.
 */
export async function askOverSsh(peer: PeerAddress, {words, input, maxAnswer}: Question,
                                 {runner, ssh}: {runner: CommandRunner; ssh: readonly string[]}): Promise<unknown> {
    const [connect, ...options] = sshWords(ssh)
    const command = [peer.program, ...words].join(' ')
    const printed = (await runner.run(connect, [...options, '--', peer.address, [peer.program, ...words.map(shellWord)].join(' ')], {
        input, maxOutput: maxAnswer, failure: failed => failureOf(peer, command, failed),
    })).toString()
    const value = valueIn(peer, printed)
    if (value === undefined) {
        throw badAnswer(peer, printed)
    }
    const told = toldBy(peer, value)
    if (told) {
        throw told
    }
    return value
}
