/** Running our program on another machine, and telling what went wrong if it did not answer. */
import {programWords, shellWord} from "@/manager/addresses"
import {isErrorCode, ManagerError} from "@/manager/errors"
import {GitLimits} from "@/manager/journal/git"
import {UNREADABLE} from "@/manager/journal/history-source"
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

/** What our program says so is about the machine that it runs on. Taken over, it would be about this one. */
const ABOUT_ITSELF: readonly string[] = ['RECORDED_NOT_APPLIED', 'NEEDS_CONFIRMATION']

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
    /** How many milliseconds the other side has for its answer, the connection included. */
    readonly maxMs: number
}

const linesOf = (text: string): readonly string[] => text.split(/[\r\n]+/).filter(line => line.trim() !== '')
/** What a program said, as details. Only here is it known to be lines: the details of other errors can be names of files. */
const saidLines = (said: string): readonly string[] => linesOf(said).map(line => line.trim())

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

/** What rsync says itself, beside what ssh and the other machine say. Ssh says the last when rsync ends it. */
const RSYNC_LINE = /^(rsync( error|\(\d+\))?: |\[(sender|receiver|generator)\] |Killed by signal )/i
/** How ssh begins what it says when it fails itself, and what it says at the end of a connection. */
const SSH_LINES: readonly RegExp[] = [
    /^(ssh(_[a-z_]+)?: |kex_|client_loop: |Connection (to|closed|reset|timed out)|Timeout, server |Received disconnect)/i,
    /^Host key verification failed|IDENTIFICATION HAS CHANGED|: Permission denied \(|Too many authentication failures/i,
    /Cannot execute command-line and remote command/i,
]
/** Rsync's exit codes if some files did not come, and the others did: they could not be read, or had gone. */
export const SOME_MISSING: readonly (number | null)[] = [23, 24]
/** How both rsyncs say that nothing moved for the time that they were given. */
const STOOD_STILL = /error: poll: timeout|io timeout after/

/** The one line that tells most. */
function gist(said: string): string | null {
    const lines = linesOf(said)
    const line = lines.find(each => TELLING.test(each)) ?? lines[lines.length - 1]
    return line === undefined ? null : cut(line.trim())
}

function peerFailed(message: string, details: readonly string[] = []): ManagerError {
    return new ManagerError('PEER_FAILED', message, details)
}

export function badAnswer({address}: PeerAddress, printed: string): ManagerError {
    const [first] = linesOf(printed)
    return peerFailed(`${address} did not answer as sample-library does: it printed `
        + `${first === undefined ? 'nothing' : JSON.stringify(cut(first))}. ${PROGRAM_ADVICE}. If it is, see that both machines `
        + 'have the same version, and that the shell there prints nothing when a command logs in')
}

/** The program there ended well, but did not get, or did not take, all that it was sent as input. */
export function questionCutOff({address}: PeerAddress, details: readonly string[] = []): ManagerError {
    return peerFailed(`The program on ${address} did not take the whole question. ${PROGRAM_ADVICE}. If it is, see that nothing there `
        + 'reads the input when a command logs in, and that your SSH config has no StdinNull for that machine', details)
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

/** Whether an error is one that our program there told of, and so about that machine whatever its code is. */
export function isToldBy({address}: PeerAddress, {message}: ManagerError): boolean {
    return message.startsWith(`On ${address}: `)
}

/** An error that our program there told of. */
function toldBy({address}: PeerAddress, value: unknown): ManagerError | null {
    if (!isErrorAnswer(value)) {
        return null
    }
    const {code, message, details} = value.error
    return isErrorCode(code) && !ABOUT_ITSELF.includes(code) ? new ManagerError(code, `On ${address}: ${message}`, details)
        : new ManagerError('PEER_FAILED', `On ${address}: ${message} (${code})`, details)
}

function unreachable({address}: PeerAddress, said: string): ManagerError {
    const login = `ssh ${address}`
    const because = (message: string): ManagerError =>
        new ManagerError('UNREACHABLE', message, saidLines(said))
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
    if (/Cannot execute command-line and remote command/i.test(said)) {
        return because(`Your SSH config has a RemoteCommand for ${address}, so ssh cannot run sample-library there. Give that machine `
            + 'another Host entry without a RemoteCommand, and use the name of that as the address')
    }
    const reason = gist(said)
    if (reason === null) {
        return because(`There is no connection to ${address}, or it broke, or the program there was ended. ssh does not say which; `
            + `this shows more: ssh -v ${address}`)
    }
    return because(`No connection to ${address}, or it broke: ${reason}. Check that the machine is `
        + `on and in the network, and that this works: ${login}`)
}

function inWords(ms: number): string {
    return ms < 120_000 ? `${ms / 1000} s` : `${ms / 60_000} minutes`
}

/** The failures that ssh and the shell there tell by an exit code of their own, whatever was to be run. */
function connectionFailure(peer: PeerAddress, command: string, status: number | null, said: string): ManagerError | null {
    const {address, program} = peer
    if (status === SSH_FAILED) {
        return unreachable(peer, said)
    }
    if (status === NO_PROGRAM && NO_NODE.test(said)) {
        // All that is known is where the program is said to be.
        const script = programWords(program).filter(word => word.endsWith('.js')).pop() ?? '/srv/app/dist/cli/main.js'
        const advised = script.includes(' ') ? `'/opt/node/bin/node "${script}"'` : `"/opt/node/bin/node ${script}"`
        return peerFailed(`Commands that log in on ${address} do not find Node there, so this failed: ${command}. Give the full `
            + `paths of both, such as: --program ${advised}. In a terminal there, this tells where Node is: `
            + 'command -v node', saidLines(said))
    }
    if (status === NO_PROGRAM) {
        return peerFailed(`This was not found on ${address}: ${command}. Commands that log in find less there than a terminal `
            + 'does. Install sample-library on that machine if it is not there, and give the full path of it with --program, a path '
            + 'with spaces in quotes', saidLines(said))
    }
    return null
}

/**
 * What ssh ended with. Rsync 3 gives that as its own exit code only if ssh has ended by the time when it looks, and otherwise
 * says that the connection was closed. Then what was said has to tell.
 */
function sshStatus({program}: PeerAddress, status: number | null, lines: readonly string[]): number | null {
    if (SOME_MISSING.includes(status)) {
        return status
    }
    if (lines.some(line => SSH_LINES.some(each => each.test(line)))) {
        return SSH_FAILED
    }
    const [first] = programWords(program)
    const isNotFound = (line: string): boolean => NO_NODE.test(line) || (line.includes(first) && /not found|no such file/i.test(line))
    return lines.some(isNotFound) ? NO_PROGRAM : status
}

/** Why rsync failed that ran `command` on the other machine. What ssh said is told as by `askOverSsh`. */
export function transferFailure(peer: PeerAddress, command: string, idleS: number,
                                {status, stderr, isTooMuch}: FailedRun): ManagerError {
    const {address} = peer
    const lines = saidLines(stderr.subarray(-DETAIL_LIMIT).toString())
    const others = lines.filter(line => !RSYNC_LINE.test(line))
    // First, as it can quote anything.
    const told = others.map(line => toldBy(peer, parsed(line))).find(error => error !== null)
    if (told) {
        return told
    }
    const failure = isTooMuch ? null : connectionFailure(peer, command, sshStatus(peer, status, others), others.join('\n'))
    if (failure) {
        return failure
    }
    if (lines.some(line => STOOD_STILL.test(line))) {
        return new ManagerError('UNREACHABLE', `Nothing moved between this machine and ${address} for ${idleS} s, so the transfer `
            + 'was ended. Try again: what has arrived is not sent again', others)
    }
    const reason = gist(others.join('\n')) ?? gist(lines.join('\n'))
    return new ManagerError('COMMAND_FAILED', `Moving audio between this machine and ${address} failed (rsync `
        + `${isTooMuch ? 'said too much' : `ended with ${status ?? 'a signal'}`})${reason === null ? '' : `: ${reason}`}`, lines)
}

/** What the git here says when this machine is in trouble, in lines that are not the other machine's. */
const OUR_DISK = /no space left|disk quota|read-only file system|unable to (?:write|create)|insufficient permission|cannot lock ref/i
/** Lines that git took over from the git on the other machine, or says about that. */
const THEIR_LINE = /^(?:remote: |error: remote unpack failed|fatal: remote error)/
/** What git says after any failure of a connection, beside the cause. */
const LINE_GONE = /hung up|unexpected disconnect|early EOF|Could not read from remote repository|make sure you have the correct access|and the repository exists|invalid index-pack output/i

/** Why git failed that exchanged history with the other machine. Null if it is trouble of this machine, or of what was fetched. */
function historyProblem(peer: PeerAddress, direction: 'fetch' | 'push', maxMs: number,
                        {status, stderr, isTooLate}: FailedRun): ManagerError | null {
    const {address} = peer
    const lines = saidLines(stderr.subarray(-DETAIL_LIMIT).toString())
    if (isTooLate) {
        return new ManagerError('UNREACHABLE', `Exchanging history with ${address} was not done within ${inWords(maxMs)}, so it was ended. `
            + 'The connection may be very slow, or it hangs, or git does on that machine. Try again; if it stays so, see whether this '
            + `answers quickly: ssh ${address} git --version`, lines)
    }
    if (lines.some(line => SSH_LINES.some(each => each.test(line)))) {
        return unreachable(peer, lines.join('\n'))
    }
    const ours = lines.filter(line => !THEIR_LINE.test(line))
    if (status === null || ours.some(line => OUR_DISK.test(line))
        || (direction === 'fetch' ? lines : ours).some(line => UNREADABLE.test(line))) {
        return null
    }
    if (lines.some(line => /\bgit\b.*(?:not found|no such file)|(?:not found|unknown command): git\b/i.test(line))) {
        return peerFailed(`Commands that log in on ${address} do not find git there. Install it, or see that the PATH of such commands has `
            + `it. This must then work: ssh ${address} git --version`, lines)
    }
    const telling = lines.filter(line => !LINE_GONE.test(line))
    const reason = gist(telling.join('\n'))
    return reason === null ? unreachable(peer, lines.join('\n'))
        : peerFailed(`Exchanging history with ${address} failed there: ${reason}`, lines)
}

/** For the git that connects to a machine: how long it may take, and what its failures are. */
export function historyFailure(peer: PeerAddress, direction: 'fetch' | 'push', maxMs: number): GitLimits {
    return {maxMs, endsAll: true, failure: failed => historyProblem(peer, direction, maxMs, failed)}
}

function failureOf(peer: PeerAddress, command: string, maxMs: number,
                   {status, stdout, stderr, isTooMuch, isTooLate}: FailedRun): ManagerError {
    const {address} = peer
    const said = stderr.subarray(-DETAIL_LIMIT).toString()
    const printed = stdout.toString()
    if (isTooMuch) {
        const [first = ''] = linesOf(printed === '' ? stderr.toString() : printed)
        return peerFailed(`${address} printed far more than an answer, such as ${JSON.stringify(cut(first))}, and was cut off. `
            + `It was asked with: ${command}. ${PROGRAM_ADVICE}`)
    }
    if (isTooLate) {
        return new ManagerError('UNREACHABLE', `${address} did not answer within ${inWords(maxMs)}, so it is no longer waited `
            + `for. It was asked with: ${command}. The machine may be very busy, or the connection or the program there hangs. Try `
            + 'again later, and if it stays so, see on that machine what this command does', saidLines(said))
    }
    // If a signal ended ssh, the connection is gone too.
    const failure = connectionFailure(peer, command, status ?? SSH_FAILED, said)
    if (failure) {
        return failure
    }
    const told = toldBy(peer, valueIn(peer, printed))
    if (told) {
        return told
    }
    if (status === 0) {
        return questionCutOff(peer, saidLines(said))
    }
    const reason = gist(said) ?? gist(printed)
    return peerFailed(`This failed on ${address} (exit code ${status}): ${command}${reason === null ? '' : `. It said: ${reason}`}. `
        + PROGRAM_ADVICE, saidLines(said))
}

/**
 * Asks our program on another machine with the command `ssh`, which has all its options, and returns the one JSON value that it printed, whose form nobody has checked yet.
 * No connection, or no answer in time, is UNREACHABLE. An error of our program there is thrown as it told it, with the
 * machine named, but as PEER_FAILED if its code would say something about this machine. Anything else that is not an
 * answer is PEER_FAILED.
 */
export async function askOverSsh(peer: PeerAddress, {words, input, maxAnswer, maxMs}: Question,
                                 {runner, ssh}: {runner: CommandRunner; ssh: readonly string[]}): Promise<unknown> {
    const [connect, ...options] = ssh
    const command = [peer.program, ...words].join(' ')
    const printed = (await runner.run(connect, [...options, '--', peer.address, [peer.program, ...words.map(shellWord)].join(' ')], {
        input, maxOutput: maxAnswer, maxMs, failure: failed => failureOf(peer, command, maxMs, failed),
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
