/** What two machines say to each other, as both of them need to know it. */
import {FORMAT} from "@/manager/journal/format"
import {CHANGE_ID, isMachineId} from "@/manager/journal/change-meta"
import {isInboxRef} from "@/manager/journal/passing-refs"
import {ManagerError} from "@/manager/errors"
import {CONTENT_HASH} from "@/manager/record"
import {Adoption} from "@/manager/sync/adoption"
import {isIdentity} from "@/manager/sync/peers"
import {Hello, MachineIdentity} from "@/manager/sync/types"
import {Content, ContentHash} from "@/manager/types"

/** Another number means that the other side is asked, or answers, in another way than told here. */
export const PROTOCOL = 2
/** The format of our journals, as it is told to others. */
export const OUR_FORMAT = FORMAT.trim()

const CONTENT = /^([0-9a-f]{64}) (0|[1-9][0-9]{0,15})$/
/** Longer than any line of a list of contents. */
const LINE_LIMIT = 100

/** Whoever asks tells its ID, which becomes part of a ref. */
export function requireMachineId(asker: string): void {
    if (!isMachineId(asker)) {
        throw new ManagerError('PEER_FAILED', `Not the ID of a machine: ${JSON.stringify(asker)}`, [asker])
    }
}

/** Far more than a large library has in all its versions, and still a list that fits in memory. */
export const MOST_CONTENTS = 5_000_000

/** What to answer to `lacking`. The count shows that the whole question arrived, and nothing there read a part of it. */
export interface LackingAnswer {
    readonly asked: number
    /** Each as `contentLine` writes it. */
    readonly lacking: readonly string[]
}

/** What to answer to `accept`: the ref that was accepted. */
export interface AcceptAnswer {
    readonly accepted: string
}

/** What to answer to `adopt`. The count is there for the same reason as with `lacking`. */
export interface AdoptAnswer extends Adoption {
    readonly asked: number
}

/** What to answer to `confirm`. The count is there for the same reason as with `lacking`. */
export interface ConfirmAnswer {
    readonly asked: number
    /** As it is now, so that a role that was taken away meanwhile counts. */
    readonly machine: MachineIdentity
    /** Whether the file that shows it is in the store there too, so that both machines have only one store. Then nothing is sound. */
    readonly sharesStore: boolean
    /** Read just now, with the right hash and size. */
    readonly sound: readonly ContentHash[]
}

/** Thousands of contents are sent as input, one on each line: a command cannot have so many words. */
export function contentLine({hash, size}: Content): string {
    return `${hash} ${size}`
}

function parseContent(line: string): Content {
    const [, hash, digits] = CONTENT.exec(line) ?? []
    const size = Number(digits)
    if (hash === undefined || !Number.isSafeInteger(size)) {
        throw new ManagerError('PEER_FAILED', `The list of contents cannot be read: ${JSON.stringify(line.slice(0, LINE_LIMIT))} `
            + 'is not a line of one')
    }
    return {hash, size}
}

/** Reads a list of contents, and refuses it at the first line that is not one, or that is one too many. */
export async function readContents(input: AsyncIterable<unknown>, most = MOST_CONTENTS): Promise<readonly Content[]> {
    const contents: Content[] = []
    let rest = ''
    for await (const chunk of input) {
        const lines = (rest + String(chunk)).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) {
            if (contents.length === most) {
                throw new ManagerError('PEER_FAILED', `The list of contents is too long: it has more than ${most}`)
            }
            contents.push(parseContent(line))
        }
        if (rest.length > LINE_LIMIT) {
            parseContent(rest)
        }
    }
    if (rest !== '') {
        throw new ManagerError('PEER_FAILED', 'The list of contents was cut off')
    }
    return contents
}

function isText(value: unknown, form: RegExp): value is string {
    return typeof value === 'string' && form.test(value)
}

const areHashes = (list: unknown): boolean => Array.isArray(list) && list.every(each => isText(each, CONTENT_HASH))

/** Whether this is a whole answer to `hello`, given to the machine with this ID, in our protocol and format. */
export function isHello(value: unknown, asker: string): value is Hello {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 10
        && 'protocol' in value && value.protocol === PROTOCOL
        && 'format' in value && value.format === OUR_FORMAT
        && 'library' in value && isText(value.library, CHANGE_ID)
        && 'head' in value && isText(value.head, CHANGE_ID)
        && 'received' in value && (value.received === null || isText(value.received, CHANGE_ID))
        && 'machine' in value && isIdentity(value.machine) && value.machine.id !== asker
        && 'journal' in value && isText(value.journal, /^\/[^\0]+$/)
        && 'inbox' in value && typeof value.inbox === 'string' && isInboxRef(value.inbox, asker)
        && 'freeBytes' in value && typeof value.freeBytes === 'number'
        && Number.isSafeInteger(value.freeBytes) && value.freeBytes >= 0
        && 'sharesBlocks' in value && typeof value.sharesBlocks === 'boolean'
}

export function isLackingAnswer(value: unknown): value is LackingAnswer {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 2
        && 'asked' in value && typeof value.asked === 'number'
        && 'lacking' in value && Array.isArray(value.lacking) && value.lacking.every(line => typeof line === 'string')
}

export function isAdoptAnswer(value: unknown): value is AdoptAnswer {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 3
        && 'asked' in value && typeof value.asked === 'number'
        && 'held' in value && areHashes(value.held)
        && 'refused' in value && areHashes(value.refused)
}

export function isConfirmAnswer(value: unknown): value is ConfirmAnswer {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 4
        && 'asked' in value && typeof value.asked === 'number'
        && 'machine' in value && isIdentity(value.machine)
        && 'sharesStore' in value && typeof value.sharesStore === 'boolean'
        && 'sound' in value && Array.isArray(value.sound) && areHashes(value.sound) && !(value.sharesStore && value.sound.length > 0)
}

export function isAcceptAnswer(value: unknown): value is AcceptAnswer {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 1
        && 'accepted' in value && typeof value.accepted === 'string'
}

/** What is printed in the place of an answer. The code can be one that another version of this program has. */
export interface ErrorAnswer {
    readonly error: {readonly code: string; readonly message: string; readonly details: readonly string[]}
}

export function isErrorAnswer(value: unknown): value is ErrorAnswer {
    if (typeof value !== 'object' || value === null || Object.keys(value).length !== 1 || !('error' in value)) {
        return false
    }
    const {error} = value
    return typeof error === 'object' && error !== null
        && Object.keys(error).length === 3
        && 'code' in error && typeof error.code === 'string'
        && 'message' in error && typeof error.message === 'string'
        && 'details' in error && Array.isArray(error.details) && error.details.every(detail => typeof detail === 'string')
}
