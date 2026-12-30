/** What this machine can ask of another one. */
import {requireAddress, requireProgram} from "@/manager/addresses"
import {ManagerError, MARKS} from "@/manager/errors"
import {CommandRunner} from "@/manager/process"
import {Adoption} from "@/manager/sync/adoption"
import {CONFIRM_MS} from "@/manager/sync/limits"
import {findIPv4, IPv4Finder, optionsForName} from "@/manager/sync/local-name"
import {askOverSsh, badAnswer, Question, questionCutOff, sshWords} from "@/manager/sync/ssh"
import {Hello, PeerAddress} from "@/manager/sync/types"
import {
    ConfirmAnswer, contentLine, isAcceptAnswer, isAdoptAnswer, isConfirmAnswer, isHello, isLackingAnswer, OUR_FORMAT, PROTOCOL,
    requireMachineId,
} from "@/manager/sync/wire"
import {Content} from "@/manager/types"

export type {Adoption} from "@/manager/sync/adoption"

/**
 * No connection, or no answer in time, is UNREACHABLE. What our program there refuses arrives with its own code and details, and any other
 * answer than one of our program is PEER_FAILED.
 */
export interface PeerLink {
    hello(): Promise<Hello>
    /** Those of the contents that it does not hold. */
    lacking(contents: readonly Content[]): Promise<readonly Content[]>
    /** Has it check what was pushed to a ref of its inbox, and take that in. */
    accept(ref: string): Promise<void>
    /** Has it check and take in the audio that was sent, and tell which of these contents its store now holds. */
    adopt(expected: readonly Content[]): Promise<Adoption>
    /**
     * Has it read these contents now, and tell which are sound, and who it is. All of them are one batch: see `toBatches`. `mark` is the
     * name of a file in our store, for which it looks in its own: see `withMark`.
     */
    confirm(contents: readonly Content[], mark: string): Promise<ConfirmAnswer>
    /** The machine that is asked, and the ID of the one that asks. */
    readonly peer: PeerAddress
    readonly asker: string
    /** For rsync and git: the command that connects, with the options that every connection has. */
    ssh(): Promise<readonly string[]>
}

/** How many milliseconds each question may take, the connection included. */
export interface AnswerLimits {
    readonly hello: number
    readonly lacking: number
    readonly accept: number
    readonly adopt: number
    readonly confirm: number
}

const MINUTE = 60_000
/** All but the first can have much to read on a slow disk. */
const DEFAULT_LIMITS: AnswerLimits = {
    hello: MINUTE, lacking: 30 * MINUTE, accept: 30 * MINUTE, adopt: 30 * MINUTE, confirm: CONFIRM_MS,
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
            + `machines ask each other, and this one version ${PROTOCOL}. ${advice(value.protocol > PROTOCOL)}`, [MARKS.protocol])
    }
    if ('format' in value && typeof value.format === 'string' && /^[1-9][0-9]{0,8}$/.test(value.format)
        && value.format !== OUR_FORMAT) {
        throw new ManagerError('PEER_FAILED', `The library on ${address} is in format ${value.format}, and that of this machine in `
            + `format ${OUR_FORMAT}. ${advice(Number(value.format) > Number(OUR_FORMAT))}`, [MARKS.format])
    }
}

/** `asker` is the ID of this machine. */
export function createPeerLink(peer: PeerAddress, asker: string,
                               deps: {runner: CommandRunner; ssh: readonly string[]; limits?: AnswerLimits; hasIPv4?: IPv4Finder}): PeerLink {
    requireAddress(peer.address)
    requireProgram(peer.program)
    requireMachineId(asker)

    const {runner, limits = DEFAULT_LIMITS, hasIPv4 = findIPv4} = deps
    let found: Promise<readonly string[]> | undefined
    /** The address is looked up once, when it is first needed. */
    const ssh = async (): Promise<readonly string[]> => [...sshWords(deps.ssh), ...await (found ??= optionsForName(peer.address, hasIPv4))]
    const ask = async (verb: keyof AnswerLimits, question: Partial<Question> = {}): Promise<unknown> =>
        askOverSsh(peer, {maxAnswer: ANSWER_LIMIT, maxMs: limits[verb], ...question, words: ['peer', verb, asker, ...question.words ?? []]},
            {runner, ssh: await ssh()})
    const refuse = (value: unknown): ManagerError => badAnswer(peer, JSON.stringify(value))

    function* listOf(contents: readonly Content[]): Generator<string> {
        for (const content of contents) {
            yield `${contentLine(content)}\n`
        }
    }

    return {
        peer, asker, ssh,
        async hello() {
            const value = await ask('hello')
            requireSameVersion(peer, value)
            if (!isHello(value, asker)) {
                throw refuse(value)
            }
            return value
        },
        async lacking(contents) {
            const value = await ask('lacking', {input: listOf(contents), maxAnswer: ANSWER_LIMIT + CONTENT_LIMIT * contents.length})
            const asked = new Set(contents.map(contentLine))
            if (isLackingAnswer(value) && value.asked !== contents.length) {
                throw questionCutOff(peer)
            }
            if (!isLackingAnswer(value) || !value.lacking.every(line => asked.has(line))) {
                throw refuse(value)
            }
            const lacking = new Set(value.lacking)
            return contents.filter(content => lacking.has(contentLine(content)))
        },
        async adopt(expected) {
            // What it refused can be more than what is expected now, from a transfer before.
            const value = await ask('adopt', {input: listOf(expected), maxAnswer: ANSWER_LIMIT + 2 * CONTENT_LIMIT * expected.length})
            const hashes = new Set(expected.map(({hash}) => hash))
            if (isAdoptAnswer(value) && value.asked !== expected.length) {
                throw questionCutOff(peer)
            }
            if (!isAdoptAnswer(value) || !value.held.every(hash => hashes.has(hash))) {
                throw refuse(value)
            }
            return {held: value.held, refused: value.refused}
        },
        async confirm(contents, mark) {
            const value = await ask('confirm', {words: [mark], input: listOf(contents), maxAnswer: ANSWER_LIMIT + CONTENT_LIMIT * contents.length})
            const hashes = new Set(contents.map(({hash}) => hash))
            if (isConfirmAnswer(value) && value.asked !== contents.length) {
                throw questionCutOff(peer)
            }
            if (!isConfirmAnswer(value) || !value.sound.every(hash => hashes.has(hash)) || new Set(value.sound).size !== value.sound.length) {
                throw refuse(value)
            }
            return value
        },
        async accept(ref) {
            const value = await ask('accept', {words: [ref]})
            if (!isAcceptAnswer(value) || value.accepted !== ref) {
                throw refuse(value)
            }
        },
    }
}
