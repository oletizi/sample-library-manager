/** What `status` tells of other machines. It goes by what was true at the last sync with each, and asks nobody. */
import {BlobStore} from "@/manager/blob-store"
import {damagedOf, loadDamage} from "@/manager/damaged-audio"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {amountOf, findLeaving, holdsAll, LeavingDeps, LibraryAt} from "@/manager/holding/leaving"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import {loadArchived} from "@/manager/sync/archived"
import {storedOf} from "@/manager/sync/contents"
import {loadPeers} from "@/manager/sync/peers"
import {Peer, Sharing} from "@/manager/sync/types"
import {ChangeId, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export interface SharingDeps {
    readonly layout: Layout
    readonly journal: Journal
    readonly store: BlobStore
    /** The ID of this machine. */
    readonly machine: string
    readonly peekState: LeavingDeps['peekState']
}

/** The library at the head that the status is about. */
export interface Shown extends Omit<LibraryAt, 'samples'> {
    /** Those that belong on this machine. */
    readonly here: ReadonlyMap<SampleId, SampleRecord>
    /** The samples that the folder does not have as they are: only of those can the audio be missing. */
    readonly waiting: readonly LibraryPath[]
}

export interface HeldElsewhere {
    /** What archives other than this machine have confirmed; null if none is known. */
    readonly held: ReadonlySet<ContentHash> | null
    /** What is wrong with the lists of that. What was on such a list does not count as confirmed. */
    readonly troubles: readonly string[]
}

export async function heldByOtherArchives(layout: Layout, peers: readonly Peer[]): Promise<HeldElsewhere> {
    const lists = await Promise.all(peers.filter(({machine}) => machine.archive).map(({machine}) => loadArchived(layout, machine.id)))
    return {
        held: lists.length === 0 ? null : new Set(lists.flatMap(({hashes}) => [...hashes])), troubles: lists.flatMap(({trouble}) => trouble ?? []),
    }
}

/** What archives had at the last sync with each. */
export interface ArchivesWord {
    readonly confirmed: ReadonlySet<ContentHash>
    /** What is wrong with the lists of that, and what to do. */
    readonly troubles: readonly string[]
}

/**
 * The word of the archives, for a change that needs audio which this machine lacks. Asks nobody. What this machine is noted for itself
 * does not count, as its own store is what tells, and a list that cannot be read is no word: it stops no change that can do without.
 */
export async function wordOfArchives(layout: Layout, machine: string): Promise<ArchivesWord> {
    let peers: readonly Peer[]
    try {
        peers = await loadPeers(layout.peers)
    } catch (e) {
        if (!(e instanceof Error) || (!(e instanceof ManagerError) && errorCode(e) === undefined)) {
            throw e
        }
        return {confirmed: new Set(), troubles: [e.message]}
    }
    const {held, troubles} = await heldByOtherArchives(layout, peers.filter(peer => peer.machine.id !== machine))
    return {confirmed: held ?? new Set(), troubles}
}

/**
 * What archives have by their own word, this machine included if it is one, but not with what it has found damaged; null if no archive is
 * known.
 */
async function heldByArchives({layout, store}: SharingDeps, others: ReadonlySet<ContentHash> | null, noted: ReadonlySet<ContentHash>):
    Promise<ReadonlySet<ContentHash> | null> {
    if (!(await loadMachine(layout.machine)).archive) {
        return others
    }
    const damaged = await damagedOf(store, noted)
    return new Set([...others ?? [], ...[...await store.list()].filter(hash => !damaged.has(hash))])
}

/** The names of the machines of which something was received that our head does not contain. */
async function unmergedOf(journal: Journal, head: ChangeId, peers: readonly Peer[]): Promise<readonly string[]> {
    const names: string[] = []
    for (const [id, change] of await journal.received()) {
        if (!await journal.contains(head, change)) {
            names.push(peers.find(({machine}) => machine.id === id)?.machine.name ?? await journal.nameOf(id) ?? id)
        }
    }
    return names.sort()
}

/** Samples with a version that no archive has, by where they are or were last, and which of them a sync here can do something for. */
async function notArchivedOf(deps: SharingDeps, {records, here}: Shown, samplesOf: () => Promise<LibraryAt['samples']>,
    others: ReadonlySet<ContentHash> | null, noted: ReadonlySet<ContentHash>): Promise<Pick<Sharing, 'notArchived' | 'canBeSent'>> {
    const held = await heldByArchives(deps, others, noted)
    if (held === null) {
        return {notArchived: null, canBeSent: []}
    }
    const unheld = [...await samplesOf()].map(([id, {contents, lastPath}]) => ({
        id, name: records.get(id)?.path ?? lastPath, lacking: [...contents.keys()].filter(hash => !held.has(hash)),
    })).filter(({lacking}) => lacking.length > 0)
    const pathsOf = (some: typeof unheld): readonly LibraryPath[] => [...new Set(some.map(({name}) => name))].sort()
    const notArchived = pathsOf(unheld)
    if (unheld.length === 0 || (await loadMachine(deps.layout.machine)).archive) {
        return {notArchived, canBeSent: notArchived}
    }
    // A damaged copy counts too, as a sync has it replaced.
    const stored = await deps.store.list()
    const isHere = ({id, lacking}: typeof unheld[number]): boolean =>
        lacking.some(hash => stored.has(hash) || here.get(id)?.content.hash === hash)
    return {notArchived, canBeSent: pathsOf(unheld.filter(isHere))}
}

async function missingOf(store: BlobStore, {here, waiting}: Shown): Promise<readonly LibraryPath[]> {
    const isWaiting = new Set(waiting)
    const behind = [...here.values()].filter(({path}) => isWaiting.has(path))
    const {lacking} = await storedOf(store, behind.map(({content: {hash, size}}) => ({hash, size})))
    const isLacking = new Set(lacking.map(({hash}) => hash))
    return behind.filter(({content}) => isLacking.has(content.hash)).map(({path}) => path).sort()
}

export async function readSharing(deps: SharingDeps, shown: Shown): Promise<Sharing> {
    const {layout, journal, store} = deps
    const peers = await loadPeers(layout.peers)
    const {hashes: noted, trouble: damagedList} = await loadDamage(layout)
    const {held: others, troubles: archivedLists} = await heldByOtherArchives(layout, peers)
    // Only read if something asks for it, and then once: it is all that the history has of every sample.
    let read: Promise<LibraryAt['samples']> | null = null
    const samplesOf = (): Promise<LibraryAt['samples']> => read ??= journal.samples(shown.head)
    const [unsent, unarchived, missing, unmerged] = await Promise.all([
        journal.countUnsent(peers.flatMap(({delivered}) => delivered ?? [])), notArchivedOf(deps, shown, samplesOf, others, noted),
        missingOf(store, shown), unmergedOf(journal, shown.head, peers),
    ])
    const leaving = await holdsAll(deps, shown.head) ? [] : await findLeaving(deps, shown.head, {...shown, samples: await samplesOf()})
    return {unsent, ...unarchived, missing, unmerged, machines: peers, damagedList, archivedLists, stillLeaving: amountOf(leaving)}
}
