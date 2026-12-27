/** The machines we know, and what we last learned of them. */
import {readFile} from "node:fs/promises"
import {ManagerError} from "@/manager/errors"
import {errorCode, replaceFile} from "@/manager/files"
import {CHANGE_ID} from "@/manager/journal/change-meta"
import {UUID} from "@/manager/record"
import {MachineIdentity, Peer} from "@/manager/sync/types"

/**
 * A host, or a user and a host. Neither begins with "-", which SSH would take for an option, also when rsync has split
 * the two; and nothing that a shell or rsync reads as more than a name.
 */
const ADDRESS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(@[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/
/** The other machine's shell runs this, so it holds no quote, expansion or second command. */
const PROGRAM = /^[A-Za-z0-9_~./][A-Za-z0-9_ ~./@%+=:,-]*$/

export function requireAddress(address: string): void {
    if (!ADDRESS.test(address)) {
        throw new ManagerError('PEER_FAILED', `Not an address that can be used: ${JSON.stringify(address)}. Use a host `
            + 'from your SSH config, where the user, port and key can be set', [address])
    }
}

export function requireProgram(program: string): void {
    if (!PROGRAM.test(program)) {
        throw new ManagerError('PEER_FAILED', `Not a program that can be used: ${JSON.stringify(program)}. Put a small `
            + 'script on the other machine that starts sample-library, and give the path of that', [program])
    }
}

function requireUsable(peers: readonly Peer[]): void {
    for (const {address, program} of peers) {
        requireAddress(address)
        requireProgram(program)
    }
}

/** Only the form that toISOString gives, which is how it is written. */
function isMoment(text: string): boolean {
    return !Number.isNaN(Date.parse(text)) && new Date(text).toISOString() === text
}

function isIdentity(value: unknown): value is MachineIdentity {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 3
        && 'id' in value && typeof value.id === 'string' && UUID.test(value.id)
        && 'name' in value && typeof value.name === 'string'
        && 'archive' in value && typeof value.archive === 'boolean'
}

function isPeer(value: unknown): value is Peer {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 7
        && 'address' in value && typeof value.address === 'string'
        && 'program' in value && typeof value.program === 'string'
        && 'machine' in value && isIdentity(value.machine)
        && 'lastSync' in value
        && (value.lastSync === null || (typeof value.lastSync === 'string' && isMoment(value.lastSync)))
        && 'delivered' in value
        && (value.delivered === null || (typeof value.delivered === 'string' && CHANGE_ID.test(value.delivered)))
        && 'applied' in value && typeof value.applied === 'boolean'
        && 'problem' in value && (value.problem === null || typeof value.problem === 'string')
}

interface PeersFile {
    readonly version: 1
    readonly peers: readonly Peer[]
}

function isPeersFile(value: unknown): value is PeersFile {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 2
        && 'version' in value && value.version === 1
        && 'peers' in value && Array.isArray(value.peers) && value.peers.every(isPeer)
}

/** The list that the value holds, if it has the form of one. Addresses and programs are not looked at here. */
function peersOf(file: string, value: unknown): readonly Peer[] {
    const bad = (reason: string): ManagerError =>
        new ManagerError('BAD_RECORD', `Bad list of known machines ${file}: ${reason}`, [file])
    if (!isPeersFile(value)) {
        throw bad('expected version 1 with a list of machines, each with just the keys and types of that version')
    }
    const {peers} = value
    if (new Set(peers.map(peer => peer.machine.id)).size !== peers.length) {
        throw bad('a machine is listed twice')
    }
    return peers
}

/** No file means that no machine is known. */
export async function loadPeers(file: string): Promise<readonly Peer[]> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return []
        }
        throw e
    }
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch (e) {
        throw new ManagerError('BAD_RECORD', `Cannot read the list of known machines ${file}: ${String(e)}`, [file])
    }
    const peers = peersOf(file, value)
    try {
        requireUsable(peers)
    } catch (e) {
        // In a file, a bad address is one more way for the list to be bad.
        throw e instanceof ManagerError
            ? new ManagerError('BAD_RECORD', `Bad list of known machines ${file}: ${e.message}`, [file]) : e
    }
    return peers
}

/** Replaces the list. Whoever calls this holds `sync.lock`, from before the list was loaded. */
export async function savePeers(file: string, peers: readonly Peer[]): Promise<void> {
    // First, so that whoever gave a bad one is told what to do about it.
    requireUsable(peers)
    const value = {version: 1, peers} as const
    peersOf(file, value)
    await replaceFile(file, handle => handle.writeFile(`${JSON.stringify(value)}\n`))
}
