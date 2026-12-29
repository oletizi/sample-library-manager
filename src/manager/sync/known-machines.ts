/** Which machines this one knows: finding, adding and forgetting them. Whoever changes the list holds `sync.lock`. */
import {ManagerError} from "@/manager/errors"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {dropArchived} from "@/manager/sync/archived"
import type {PeerLink} from "@/manager/sync/peer-link"
import {loadPeers, savePeers} from "@/manager/sync/peers"
import {Connected, Hello, MachineIdentity, Peer, PeerAddress} from "@/manager/sync/types"
import {ChangeId} from "@/manager/types"

const nameOf = ({address, machine: {name}}: Peer): string => name === address ? name : `${name} (${address})`

/** The machine that a word names: by its address, its name or its ID, whatever the letter case. */
function find(peers: readonly Peer[], word: string): Peer {
    const wanted = word.toLowerCase()
    const isIt: readonly ((peer: Peer) => string)[] = [peer => peer.address, peer => peer.machine.id, peer => peer.machine.name]
    for (const partOf of isIt) {
        const found = peers.filter(peer => partOf(peer).toLowerCase() === wanted)
        if (found.length === 1) {
            return found[0]
        }
        if (found.length > 1) {
            throw new ManagerError('NOT_FOUND', `Several machines are called ${JSON.stringify(word)}. Name one by its ID: `
                + found.map(peer => `${peer.machine.id} (${peer.address})`).join(', '), found.map(peer => peer.machine.id))
        }
    }
    throw new ManagerError('NOT_FOUND', `No machine is known here as ${JSON.stringify(word)}. `
        + (peers.length === 0 ? 'None is known yet; add one with: sample-library connect <address>'
            : `Known are: ${peers.map(nameOf).join(', ')}`), [word])
}

/** Those that are named, each once; all if none is. NOT_FOUND if one is not known, and then none is taken. */
export function chooseMachines(peers: readonly Peer[], words: readonly string[] = []): readonly Peer[] {
    return words.length === 0 ? peers : [...new Set(words.map(word => find(peers, word)))]
}

/** Refuses a machine whose library did not begin as a copy of ours, or as the one that ours is a copy of. */
export async function requireSameLibrary(journal: Journal, {address}: PeerAddress, {library}: Hello): Promise<ChangeId> {
    const ours = await journal.firstChange()
    if (library !== ours) {
        throw new ManagerError('JOURNAL_REFUSED', `The library on ${address} is another one: its history begins with another change. `
            + 'Only machines whose libraries began as copies of one another can sync', [library])
    }
    return ours
}

/** What it means if the machine that was known was an archive and the one that answers now is none; empty if that is not so. */
export const archiveLost = ({address, machine}: Peer, now: MachineIdentity): string => !machine.archive || now.archive ? ''
    : `There is no longer an archive at ${address}, so nothing there keeps the versions that are replaced or deleted. If that machine is to `
        + 'keep them all, run this on it: sample-library machine --archive'

/** That another machine answers where one was known, and what that means. */
export function replacedNote(before: Peer, now: MachineIdentity): string {
    const lost = archiveLost(before, now)
    return `Another machine answers at ${before.address} than before: it is now ${JSON.stringify(now.name)}, with a new ID. It was taken for `
        + `${JSON.stringify(before.machine.name)} set up again, and takes its place${lost && `. ${lost}`}`
}

/** The same if the one that answers was known at another address. */
function movedNote(earlier: Peer, before: Peer, now: MachineIdentity): string {
    const lost = archiveLost(before, now)
    return `Another machine answers at ${before.address} than before: it is now ${JSON.stringify(now.name)}, which was known here at `
        + `${earlier.address}. It takes the place of ${JSON.stringify(before.machine.name)}${lost && `. ${lost}`}`
}

export interface KnownMachinesDeps {
    readonly layout: Layout
    readonly journal: Journal
    readonly linkTo: (peer: PeerAddress) => PeerLink
}

/**
 * Asks the machine at an address who it is, and adds it, or gives it the new address if it is known already. Another one that
 * was known at just that address is replaced, and told of: it is not there any more.
 */
export async function connectLocked({address, program}: PeerAddress, {layout, journal, linkTo}: KnownMachinesDeps): Promise<Connected> {
    const answer = await linkTo({address, program}).hello()
    await requireSameLibrary(journal, {address, program}, answer)
    const peers = await loadPeers(layout.peers)
    const earlier = peers.find(({machine}) => machine.id === answer.machine.id)
    const peer: Peer = {
        ...earlier ?? {lastSync: null, delivered: null, applied: false, problem: null}, address, program, machine: answer.machine,
    }
    const replaced = peers.find(other => other !== earlier && other.address === address && other.program === program)
    await savePeers(layout.peers, [...peers.filter(other => other !== earlier && other !== replaced), peer])
    const notes = [
        earlier === undefined ? '' : archiveLost(earlier, answer.machine),
        replaced === undefined ? '' : earlier === undefined ? replacedNote(replaced, answer.machine) : movedNote(earlier, replaced, answer.machine),
    ].filter(note => note !== '')
    return {...peer, note: notes.length === 0 ? null : notes.join('. ')}
}

export async function disconnectLocked(word: string, layout: Layout): Promise<void> {
    const peers = await loadPeers(layout.peers)
    const gone = find(peers, word)
    await savePeers(layout.peers, peers.filter(peer => peer !== gone))
    await dropArchived(layout, gone.machine.id)
}
