/** What `status` tells of other machines. It goes by what was true at the last sync with each, and asks nobody. */
import {BlobStore} from "@/manager/blob-store"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {loadMachine} from "@/manager/machine-file"
import {loadArchived} from "@/manager/sync/archived"
import {contentsOf, liveOf, storedOf} from "@/manager/sync/contents"
import {loadPeers} from "@/manager/sync/peers"
import {Peer, Sharing} from "@/manager/sync/types"
import {ChangeId, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export interface SharingDeps {
    readonly layout: Layout
    readonly journal: Journal
    readonly store: BlobStore
}

/** The library at the head that the status is about. */
export interface Shown {
    readonly head: ChangeId
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    /** The samples that the folder does not have as they are: only of those can the audio be missing. */
    readonly waiting: readonly LibraryPath[]
}

/** What archives have confirmed, this machine included if it is one; null if no archive is known. */
async function heldByArchives({layout, store}: SharingDeps, peers: readonly Peer[]): Promise<ReadonlySet<ContentHash> | null> {
    const lists = await Promise.all(peers.filter(({machine}) => machine.archive).map(({machine}) => loadArchived(layout, machine.id)))
    if ((await loadMachine(layout.machine)).archive) {
        lists.push(await store.list())
    }
    return lists.length === 0 ? null : new Set(lists.flatMap(list => [...list]))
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

export async function readSharing(deps: SharingDeps, {head, records, waiting}: Shown): Promise<Sharing> {
    const {layout, journal, store} = deps
    const peers = await loadPeers(layout.peers)
    const held = await heldByArchives(deps, peers)

    let notArchived: readonly LibraryPath[] | null = null
    if (held !== null) {
        const unheld = [...await journal.samples(head)]
            .filter(([, {contents}]) => [...contents.keys()].some(hash => !held.has(hash)))
        notArchived = [...new Set(unheld.map(([id, {lastPath}]) => records.get(id)?.path ?? lastPath))].sort()
    }

    const isWaiting = new Set(waiting)
    const behind = liveOf(records).filter(({path}) => isWaiting.has(path))
    const lacking = new Set((await storedOf(store, contentsOf(new Map(behind.map(({content: {hash, size}}) => [hash, size])))))
        .lacking.map(({hash}) => hash))
    return {
        unsent: await journal.countUnsent(peers.flatMap(({delivered}) => delivered ?? [])), notArchived,
        missing: behind.filter(({content}) => lacking.has(content.hash)).map(({path}) => path).sort(),
        unmerged: await unmergedOf(journal, head, peers), machines: peers,
    }
}
