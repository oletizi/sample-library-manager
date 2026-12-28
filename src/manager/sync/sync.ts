/** A whole sync: this machine with all the others that it can reach. */
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {withLock, withLockInTime} from "@/manager/lock"
import {loadMachine} from "@/manager/machine-file"
import {Merging} from "@/manager/merging"
import {alteredBetween, NOTHING_LEFT, PendingChanges, union} from "@/manager/pending-changes"
import {TransferDeps} from "@/manager/sync/audio-transfer"
import {contentsOf, liveContents, liveOf, storedOf} from "@/manager/sync/contents"
import {chooseMachines, connectLocked, disconnectLocked, KnownMachinesDeps} from "@/manager/sync/known-machines"
import {placingHere, StillToPlace} from "@/manager/sync/placing"
import {loadPeers, savePeers} from "@/manager/sync/peers"
import {createSession, Session} from "@/manager/sync/session"
import {MachineOutcome, Peer, PeerAddress, SyncOptions, SyncReport} from "@/manager/sync/types"
import {ChangeId, Content, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export interface SyncDeps extends KnownMachinesDeps {
    readonly layout: Layout
    readonly journal: Journal
    readonly pending: Pick<PendingChanges, 'finish' | 'peekState'>
    readonly merging: Pick<Merging, 'mergeReceivedLocked'>
    readonly transfer: Omit<TransferDeps, 'onProgress' | 'stillToPlace'>
    readonly now: () => Date
    readonly gitMs: number
    /** How many milliseconds to wait for another command to be done with the library. */
    readonly lockMs: number
}

/** The same that a library offers, and for whoever holds `sync.lock` already, the work without taking that. */
export interface Syncing {
    sync(options?: SyncOptions): Promise<SyncReport>
    connect(peer: PeerAddress): Promise<Peer>
    disconnect(name: string): Promise<void>
    syncLocked(options?: SyncOptions): Promise<SyncReport>
    connectLocked(peer: PeerAddress): Promise<Peer>
    /** What the sample folder of this machine still needs. */
    readonly stillToPlace: StillToPlace
}

type Records = ReadonlyMap<SampleId, SampleRecord>

interface Merged {
    readonly head: ChangeId
    readonly records: Records
    /** How many samples are shown differently since, and which of those have no audio here yet. */
    readonly affected: number
    readonly silent: ReadonlySet<LibraryPath>
    readonly kept: readonly LibraryPath[]
    /** What was received and cannot be merged, by the ID of the machine that it came from. */
    readonly refused: ReadonlyMap<string, string>
}

export function createSyncing(deps: SyncDeps): Syncing {
    const {layout, journal, pending, merging, transfer, linkTo} = deps
    const {store} = transfer
    const stillToPlace = placingHere(journal, store, pending)

    const lackingHere = async (contents: readonly Content[]): Promise<readonly Content[]> => (await storedOf(store, contents)).lacking

    const withLibrary = <T>(work: () => Promise<T>): Promise<T> =>
        withLockInTime(layout.lock, 'merging what other machines have changed', deps.lockMs, work)

    /** Merges all that was received, now or earlier, and has the folder follow. */
    const merge = (): Promise<Merged> => withLibrary(async () => {
        const finished = await pending.finish()
        const before = await journal.records()
        const refused = new Map<string, string>()
        const results = await merging.mergeReceivedLocked((sender, {message}) => refused.set(sender, message))
        const head = await journal.head()
        const records = await journal.records(head)
        const altered = alteredBetween(before, records)
        const missing = new Set(results.flatMap(result => result.missing))
        // What was kept of these is judged anew, by the merge and by the last look at the folder.
        const judged = new Set([...altered].flatMap(id => before.get(id)?.path ?? []))
        const earlier = (finished ?? NOTHING_LEFT).kept.filter(name => !judged.has(name))
        return {
            head, records, refused,
            affected: (finished?.affected ?? 0) + altered.size,
            silent: new Set(liveOf(records).filter(({id, path}) => altered.has(id) && missing.has(path)).map(({path}) => path)),
            kept: results.reduce<readonly LibraryPath[]>((all, {kept}) => union(all, kept), earlier),
        }
    })

    /** Which contents are needed here of a history: all of it on an archive, and otherwise what its live samples have. */
    async function neededOf(at: ChangeId, isWhole: boolean): Promise<readonly Content[]> {
        return isWhole ? contentsOf(await journal.contents(at)) : liveContents(await journal.recordsOf(at))
    }

    /** Asks each machine who it is, all at once, as those that do not answer take a while. */
    async function reach(sessions: ReadonlyMap<Peer, Session>, known: readonly Peer[]): Promise<void> {
        // A rejection is about this machine. The others are waited for, so that nothing goes on once the caller was told.
        for (const greeting of await Promise.allSettled([...sessions.values()].map(session => session.greet()))) {
            if (greeting.status === 'rejected') {
                throw greeting.reason
            }
        }
        // One after the other, so that no two are taken for the same machine.
        for (const [peer, session] of sessions) {
            await session.recognize(known.filter(other => other !== peer).map(other => sessions.get(other)?.peer() ?? other))
        }
    }

    /** What is told of histories that could not be merged, though the machines that they came from were not asked now. */
    async function strangers(refused: ReadonlyMap<string, string>, peers: readonly Peer[]): Promise<readonly MachineOutcome[]> {
        const outcomes: MachineOutcome[] = []
        for (const [id, problem] of refused) {
            const known = peers.find(peer => peer.machine.id === id)
            outcomes.push({
                name: known?.machine.name ?? await journal.nameOf(id) ?? `machine ${id}`, address: known?.address ?? '',
                reached: false, problem: `What was received from it cannot be merged: ${problem}`, note: null,
                audioFetched: 0, audioSent: 0, audioUnconfirmed: 0, received: false, delivered: false, applied: false,
            })
        }
        return outcomes
    }

    async function syncLocked({machines, allVersions = false, onProgress}: SyncOptions = {}): Promise<SyncReport> {
        const peers = await loadPeers(layout.peers)
        const chosen = chooseMachines(peers, machines)
        const isWhole = allVersions || (await loadMachine(layout.machine)).archive
        const sessionOf = new Map(chosen.map(peer => [peer, createSession(peer, linkTo(peer),
            {layout, journal, transfer: {...transfer, onProgress, stillToPlace}, now: deps.now, gitMs: deps.gitMs})]))
        const save = async (): Promise<void> => {
            if (chosen.length > 0) {
                await savePeers(layout.peers, peers.map(peer => sessionOf.get(peer)?.peer() ?? peer))
            }
        }
        try {
            return await syncWith(sessionOf, peers, isWhole, save)
        } catch (e) {
            // What was found wrong with other machines would be lost. If that fails too, the first error is the one to know.
            await save().catch(() => undefined)
            throw e
        }
    }

    /** `save` writes down what is known of the machines so far. */
    async function syncWith(sessionOf: ReadonlyMap<Peer, Session>, peers: readonly Peer[], isWhole: boolean,
                            save: () => Promise<void>): Promise<SyncReport> {
        await reach(sessionOf, peers)
        await save()
        const all = [...sessionOf.values()]
        const sessions = [...all.filter(each => each.isArchive()), ...all.filter(each => !each.isArchive())]

        // Before anything that can take long or fail: what an archive has can no longer be lost here.
        const ours = contentsOf(await journal.contents())
        for (const session of sessions.filter(each => each.isArchive())) {
            await session.send(ours)
        }
        for (const session of sessions) {
            const theirs = await session.receive()
            if (theirs !== null) {
                await session.fetch(await lackingHere(await neededOf(theirs, isWhole)))
            }
        }

        const {head, records, affected, silent, kept, refused} = await merge()
        for (const session of sessions) {
            const why = refused.get(session.peer().machine.id)
            if (why !== undefined) {
                session.refuse(`What was received from it cannot be merged: ${why}`)
            }
        }
        const elsewhere = new Map([...refused].filter(([id]) => !sessions.some(each => each.peer().machine.id === id)))

        const [live, every] = [liveContents(records), contentsOf(await journal.contents(head))]
        const needed = isWhole ? every : live
        for (const session of sessions) {
            await session.fetch(await lackingHere(needed))
        }
        // Puts the audio in place that came after the folder had followed the merge, from here or delivered by another machine.
        // What is lacking is asked first: so it is placed or reported, even if it comes at this very moment.
        const {lacking, placed} = await withLibrary(async () => ({
            lacking: new Set((await lackingHere(needed)).map(({hash}) => hash)), placed: await pending.finish(),
        }))

        for (const session of sessions) {
            await session.send(session.isArchive() ? every : live)
            await session.deliver(head)
            session.close()
            await save()
        }

        const isMissing = (hash: ContentHash): boolean => lacking.has(hash) && !sessions.some(session => session.mayHave(hash))
        const isLive = new Set(live.map(({hash}) => hash))
        const came = liveOf(records).filter(({path, content}) => silent.has(path) && !lacking.has(content.hash)).length
        return {
            head, affected: affected + Math.max(0, (placed?.affected ?? 0) - came),
            machines: [
                ...await Promise.all(sessions.map(session => session.outcome(head))), ...await strangers(elsewhere, peers),
            ],
            missing: liveOf(records).filter(({content}) => isMissing(content.hash)).map(({path}) => path).sort(),
            missingOldVersions: isWhole ? [...lacking].filter(hash => isMissing(hash) && !isLive.has(hash)).sort() : [],
            kept: union(kept, placed?.kept ?? []),
        }
    }

    const alone = <T>(purpose: string, work: () => Promise<T>): Promise<T> => withLock(layout.syncLock, purpose, work)

    return {
        syncLocked, stillToPlace,
        connectLocked: peer => connectLocked(peer, deps),
        sync: options => alone('syncing with other machines', () => syncLocked(options)),
        connect: peer => alone('connecting a machine', () => connectLocked(peer, deps)),
        disconnect: name => alone('forgetting a machine', () => disconnectLocked(name, layout)),
    }
}
