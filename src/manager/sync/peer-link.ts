/** What this machine can ask of another one. */
import {requireAddress, requireProgram} from "@/manager/addresses"
import {ManagerError} from "@/manager/errors"
import {CommandRunner} from "@/manager/process"
import {askOverSsh, badAnswer, Question, sshWords} from "@/manager/sync/ssh"
import {Hello, PeerAddress} from "@/manager/sync/types"
import {
    contentLine, isAcceptAnswer, isHello, isLackingAnswer, OUR_FORMAT, PROTOCOL, requireMachineId,
} from "@/manager/sync/wire"
import {Content} from "@/manager/types"

/**
 * No connection is UNREACHABLE. What our program there refuses arrives with its own code and details, and any other
 * answer than one of our program is PEER_FAILED.
 */
export interface PeerLink {
    hello(): Promise<Hello>
    /** Those of the contents that it does not hold. */
    lacking(contents: readonly Content[]): Promise<readonly Content[]>
    /** Has it check what was pushed to a ref of its inbox, and take that in. */
    accept(ref: string): Promise<void>
    /** For rsync and git: the command that connects, with the options that every connection has. */
    readonly ssh: readonly string[]
}

/** More than any answer that does not tell of contents one by one. */
const ANSWER_LIMIT = 1024 * 1024
/** More than one content takes in an answer. */
const CONTENT_LIMIT = 120

/** Refuses a machine whose program or journal is of another version, and tells which of the two is to be updated. */
function requireSameVersion({address}: PeerAddress, value: unknown): void {
    const advice = (isTheirsNewer: boolean): string =>
        `Update sample-library on ${isTheirsNewer ? 'this machine' : address}, so that both have the same version`
    if (typeof value !== 'object' || value === null) {
        return
    }
    if ('protocol' in value && typeof value.protocol === 'number' && value.protocol !== PROTOCOL) {
        throw new ManagerError('PEER_FAILED', `sample-library on ${address} speaks version ${value.protocol} of the language in which `
            + `machines ask each other, and this one version ${PROTOCOL}. ${advice(value.protocol > PROTOCOL)}`, ['protocol'])
    }
    if ('format' in value && typeof value.format === 'string' && /^[1-9][0-9]{0,8}$/.test(value.format)
        && value.format !== OUR_FORMAT) {
        throw new ManagerError('PEER_FAILED', `The library on ${address} is in format ${value.format}, and that of this machine in `
            + `format ${OUR_FORMAT}. ${advice(Number(value.format) > Number(OUR_FORMAT))}`, ['format'])
    }
}

/** `asker` is the ID of this machine. */
export function createPeerLink(peer: PeerAddress, asker: string,
                               deps: {runner: CommandRunner; ssh: readonly string[]}): PeerLink {
    requireAddress(peer.address)
    requireProgram(peer.program)
    requireMachineId(asker)

    const ask = (verb: string, question: Partial<Question> = {}): Promise<unknown> =>
        askOverSsh(peer, {maxAnswer: ANSWER_LIMIT, ...question, words: ['peer', verb, asker, ...question.words ?? []]}, deps)
    const refuse = (value: unknown): ManagerError => badAnswer(peer, JSON.stringify(value))

    return {
        ssh: sshWords(deps.ssh),
        async hello() {
            const value = await ask('hello')
            requireSameVersion(peer, value)
            if (!isHello(value, asker)) {
                throw refuse(value)
            }
            return value
        },
        async lacking(contents) {
            function* list(): Generator<string> {
                for (const content of contents) {
                    yield `${contentLine(content)}\n`
                }
            }

            const value = await ask('lacking', {input: list(), maxAnswer: ANSWER_LIMIT + CONTENT_LIMIT * contents.length})
            const asked = new Set(contents.map(contentLine))
            if (!isLackingAnswer(value) || value.asked !== contents.length || !value.lacking.every(line => asked.has(line))) {
                throw refuse(value)
            }
            const lacking = new Set(value.lacking)
            return contents.filter(content => lacking.has(contentLine(content)))
        },
        async accept(ref) {
            const value = await ask('accept', {words: [ref]})
            if (!isAcceptAnswer(value) || value.accepted !== ref) {
                throw refuse(value)
            }
        },
    }
}
