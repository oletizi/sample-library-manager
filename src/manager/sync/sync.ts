/** A whole sync: this machine with all the others that it can reach. */
import {BlobStore} from "@/manager/blob-store"
import {damagedOf, knownDamage, noteDamage, withoutDamaged} from "@/manager/damaged-audio"
import {letGo} from "@/manager/holding/leaving"
import {Part, partOf, unsettledRules} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {Layout} from "@/manager/layout"
import {withLock, withLockInTime} from "@/manager/lock"
import {loadMachine} from "@/manager/machine-file"
import {Merging} from "@/manager/merging"
import {alteredBetween, alteredHere, isTaken, NOTHING_LEFT, PendingChanges, union} from "@/manager/pending-changes"
import {TransferDeps} from "@/manager/sync/audio-transfer"
import {contentsOf, contentsOfSamples, storedOf} from "@/manager/sync/contents"
import {chooseMachines, connectLocked, disconnectLocked, KnownMachinesDeps} from "@/manager/sync/known-machines"
import {allVersionsOf, neededBy, versionsBy} from "@/manager/sync/needed"
import {foreseenHere, placingHere, StillToPlace} from "@/manager/sync/placing"
import {loadPeers, savePeers} from "@/manager/sync/peers"
import {createSession, Session} from "@/manager/sync/session"
import {sweepMarks} from "@/manager/sync/store-mark"
import {unrecordedFiles} from "@/manager/sync/unrecorded-files"
import {Connected, MachineOutcome, Peer, PeerAddress, SyncOptions, SyncReport} from "@/manager/sync/types"
import {ChangeId, Content, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export interface SyncDeps extends KnownMachinesDeps {
    readonly layout: Layout
    /** The ID of this machine. */
    readonly machine: string
    readonly journal: Journal
    readonly pending: Pick<PendingChanges, 'finish' | 'findDamaged' | 'peekState' | 'here'>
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
    connect(peer: PeerAddress): Promise<Connected>
    disconnect(name: string): Promise<void>
    syncLocked(options?: SyncOptions): Promise<SyncReport>
    connectLocked(peer: PeerAddress): Promise<Connected>
    /** What the sample folder of this machine still needs. */
    readonly stillToPlace: StillToPlace
}

type Records = ReadonlyMap<SampleId, SampleRecord>

interface Merged {
    readonly head: ChangeId
    readonly records: Records
    /** What of them belongs here. */
    readonly part: Part
    /** How many samples that belong here are shown differently since, and which of those have no audio here yet. */
    readonly affected: number
    readonly silent: ReadonlySet<LibraryPath>
    readonly kept: readonly LibraryPath[]
    /** What was received and cannot be merged, by the ID of the machine that it came from. */
    readonly refused: ReadonlyMap<string, string>
    /** Stored audio that was found damaged as the folder needs it, by the path that waits for it. */
    readonly spoiled: ReadonlyMap<LibraryPath, readonly ContentHash[]>
}

/** What is known to be damaged in the store, during one sync. */
interface Damage {
    readonly hashes: ReadonlySet<ContentHash>
    /** What was wrong with the list of it at the start. */
    readonly trouble: string | null
    /** Reads what may be damaged. */
    look(suspects: Iterable<ContentHash>): Promise<void>
    /** Drops what is sound by now. */
    refresh(): Promise<void>
}

interface SyncScope {
    /** Whether this machine is an archive, which needs every version of everything. */
    readonly isArchive: boolean
    /** Whether every version is wanted of what belongs here. */
    readonly allVersions: boolean
    /** The store without what is damaged in it. */
    readonly sound: BlobStore
    readonly damage: Damage
}

export function createSyncing(deps: SyncDeps): Syncing {
    const {layout, machine, journal, pending, merging, transfer, linkTo} = deps
    const {store} = transfer
    const stillToPlace = placingHere({journal, machine, store, pending})

    const withLibrary = <T>(work: () => Promise<T>, purpose = 'merging what other machines have changed'): Promise<T> =>
        withLockInTime(layout.lock, purpose, deps.lockMs, work)

    async function loadDamage(): Promise<Damage> {
        const known = await knownDamage(layout, store)
        const hashes = new Set(known.hashes)
        return {
            hashes, trouble: known.trouble,
            look: async suspects => (await damagedOf(store, suspects)).forEach(hash => hashes.add(hash)),
            async refresh() {
                const still = await damagedOf(store, hashes)
                hashes.forEach(hash => still.has(hash) || hashes.delete(hash))
            },
        }
    }

    /** Merges all that was received, now or earlier, and has the folder follow. */
    const merge = (): Promise<Merged> => withLibrary(async () => {
        const finished = await pending.finish()
        const from = await journal.head()
        const before = await journal.records(from)
        const refused = new Map<string, string>()
        const results = await merging.mergeReceivedLocked((sender, {message}) => refused.set(sender, message))
        const head = await journal.head()
        // What one change shows never alters.
        const records = head === from ? before : await journal.records(head)
        const earlierPart = await partOf(journal, machine, from, before)
        const part = head === from ? earlierPart : await partOf(journal, machine, head, records)
        const altered = alteredBetween(before, records)
        const missing = new Set(results.flatMap(result => result.missing))
        // What was kept of these is judged anew, by the merge and by the last look at the folder.
        const judged = new Set([...altered].flatMap(id => before.get(id)?.path ?? []))
        const earlier = (finished ?? NOTHING_LEFT).kept.filter(name => !judged.has(name))
        return {
            head, records, part, refused, spoiled: await pending.findDamaged(),
            affected: (finished?.affected ?? 0) + alteredHere({records: before, part: earlierPart}, {records, part}).size,
            silent: new Set(part.of(records).filter(({id, path}) => altered.has(id) && missing.has(path)).map(({path}) => path)),
            kept: results.reduce<readonly LibraryPath[]>((all, {kept}) => union(all, kept), earlier),
        }
    })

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
        const {archive: isArchive} = await loadMachine(layout.machine)
        const damage = await loadDamage()
        // What is damaged here counts as lacking: it is not sent, and is fetched.
        const sound = withoutDamaged(store, damage.hashes)
        const moving = {...transfer, store: sound, onProgress, stillToPlace: placingHere({journal, machine, store: sound, pending})}
        const sessionOf = new Map(chosen.map(peer =>
            [peer, createSession(peer, linkTo(peer), {layout, journal, transfer: moving, now: deps.now, gitMs: deps.gitMs})]))
        const save = async (): Promise<void> => {
            if (chosen.length > 0) {
                await savePeers(layout.peers, peers.map(peer => sessionOf.get(peer)?.peer() ?? peer))
            }
        }
        try {
            await sweepMarks(layout.store, machine)
            return await syncWith(sessionOf, peers, {isArchive, allVersions, sound, damage}, save)
        } catch (e) {
            // What was found wrong with other machines would be lost. If that fails too, the first error is the one to know.
            await save().catch(() => undefined)
            throw e
        }
    }

    /** Those of the paths that were kept which still are: a file that has left the folder since, and that is to be gone, is not. */
    async function notLeft(kept: readonly LibraryPath[]): Promise<readonly LibraryPath[]> {
        if (kept.length === 0) {
            return kept
        }
        const head = await journal.head()
        const wanted = new Set(Array.from((await pending.here(head, await journal.records(head))).values(), ({path: name}) => name))
        const files = await Promise.all(kept.map(name => wanted.has(name) || isTaken(layout.folder, name)))
        return kept.filter((_, index) => files[index])
    }

    /** `save` writes down what is known of the machines so far. */
    async function syncWith(sessionOf: ReadonlyMap<Peer, Session>, peers: readonly Peer[],
                            {isArchive, allVersions, sound, damage}: SyncScope,
                            save: () => Promise<void>): Promise<SyncReport> {
        const lackingHere = async (contents: readonly Content[]): Promise<readonly Content[]> => (await storedOf(sound, contents)).lacking
        async function fetchFrom(session: Session, contents: readonly Content[]): Promise<void> {
            await session.fetch(await lackingHere(contents))
            await damage.refresh()
        }
        async function sendTo(session: Session, contents: readonly Content[]): Promise<void> {
            await session.send(contents)
            await damage.look(session.doubtful)
        }

        await reach(sessionOf, peers)
        await save()
        const all = [...sessionOf.values()]
        const sessions = [...all.filter(each => each.isArchive()), ...all.filter(each => !each.isArchive())]

        // Before anything that can take long or fail: what an archive has can no longer be lost here.
        const archives = sessions.filter(each => each.isArchive())
        const ours = archives.length === 0 ? [] : contentsOf(await journal.contents())
        for (const session of archives) {
            await sendTo(session, ours)
        }
        for (const session of sessions) {
            const theirs = await session.receive()
            if (theirs !== null && isArchive) {
                await fetchFrom(session, contentsOf(await journal.contents(theirs)))
            }
        }
        if (!isArchive && sessions.length > 0) {
            // Only once every history is here, as one of them can have moved a sample away that another still has.
            const coming = await foreseenHere(journal, machine)
            for (const session of sessions) {
                await fetchFrom(session, coming)
            }
        }

        const {head, records, part, affected, silent, kept, refused, spoiled} = await merge()
        await damage.look([...spoiled.values()].flat())
        for (const session of sessions) {
            const why = refused.get(session.peer().machine.id)
            if (why !== undefined) {
                session.refuse(`What was received from it cannot be merged: ${why}`)
            }
        }
        const elsewhere = new Map([...refused].filter(([id]) => !sessions.some(each => each.peer().machine.id === id)))

        const [samples, conflicts] = [await journal.samples(head), await journal.conflicts(head)]
        const [every, versions, current] = [allVersionsOf(samples), versionsBy(part, records, samples), neededBy(part, {records, conflicts})]
        const wanted = isArchive ? every : allVersions ? versions : current
        const isWanted = new Set(wanted.map(({hash}) => hash))
        // Whatever is stored here and damaged is replaced too, be it an older version or of a sample that is not held: `check` tells of
        // it until then, and it can be all that keeps a file where it should not be any more. It brings nothing that was not here.
        const needed = [...wanted, ...every.filter(({hash}) => damage.hashes.has(hash) && !isWanted.has(hash))]
        for (const session of sessions) {
            await fetchFrom(session, needed)
        }
        // Puts the audio in place that came after the folder had followed the merge, from here or delivered by another machine.
        // What is lacking is asked first: so it is placed or reported, even if it comes at this very moment.
        const {lacking, placed, unrecorded} = await withLibrary(async () => ({
            lacking: new Set((await lackingHere(needed)).map(({hash}) => hash)), placed: await pending.finish(),
            unrecorded: await unrecordedFiles(layout.folder, journal, pending),
        }))

        for (const session of sessions) {
            const {machine: {id}} = session.peer()
            await sendTo(session, session.isArchive() ? every : neededBy(await partOf(journal, id, head, records), {records, conflicts}))
            await session.deliver(head)
            session.close()
            await save()
        }

        // Also if the list was bad at the start: a check can have made a new one since.
        const noteTrouble = await noteDamage(layout, store, damage.hashes)

        // Last of all, once whatever another machine lacked was sent from here.
        const {finish, peekState} = pending
        const {released, stillLeaving, notConfirmed, notRemoved, kept: keptAtLast} = await letGo({
            layout, machine, journal, store, finish, peekState, withLibrary: work => withLibrary(work, 'letting go of audio that is not held here'),
        }, sessions, {head, records, conflicts, samples, part})
        // What is gone is not damaged any more.
        const goneTrouble = released.files === 0 ? null : await noteDamage(layout, store, [])
        // An archive can have been lost while it read.
        await save()

        // If our copy is damaged, one that came damaged from another machine is no better than none.
        const isMissing = (hash: ContentHash): boolean => lacking.has(hash)
            && !sessions.some(session => session.mayHave(hash) && !(damage.hashes.has(hash) && session.hasSpoiled(hash)))
        // What was kept only for damaged audio is judged by the last look at the folder.
        const stillKept = kept.filter(name => !(spoiled.get(name) ?? []).some(hash => !damage.hashes.has(hash)))
        const isShown = new Set(contentsOfSamples(part.of(records)).map(({hash}) => hash))
        // What does not belong here is not missed, also if a damaged copy of it could not be replaced.
        const isMissed = new Set((isArchive ? every : [...versions, ...current]).map(({hash}) => hash))
        const came = part.of(records).filter(({path, content}) => silent.has(path) && !lacking.has(content.hash)).length
        return {
            head, affected: affected + Math.max(0, (placed?.affected ?? 0) - came),
            machines: [
                ...await Promise.all(sessions.map(session => session.outcome(head))), ...await strangers(elsewhere, peers),
            ],
            missing: part.of(records).filter(({content}) => isMissing(content.hash)).map(({path}) => path).sort(),
            missingOldVersions: [...lacking].filter(hash => isMissing(hash) && isMissed.has(hash) && !isShown.has(hash)).sort(),
            kept: union(await notLeft(union(stillKept, placed?.kept ?? [])), keptAtLast), damagedList: damage.trouble ?? noteTrouble ?? goneTrouble, unrecorded,
            unsettledRules: unsettledRules(part, isArchive), released, stillLeaving, notConfirmed, notRemoved,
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
