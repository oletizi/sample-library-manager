/** The work with one other machine during a sync. What goes wrong with it stays here, and is told in the end. */
import {ManagerError, MARKS} from "@/manager/errors"
import {Journal} from "@/manager/journal/git-journal"
import {isOlder} from "@/manager/journal/receiver"
import {Layout} from "@/manager/layout"
import {fetchedFrom} from "@/manager/sync/adoption"
import {loadArchived, saveArchived} from "@/manager/sync/archived"
import {DEFAULT_LIMITS, fetchAudio, sendAudio, toBatches, TransferDeps, Trouble, unique} from "@/manager/sync/audio-transfer"
import {storedOf} from "@/manager/sync/contents"
import {archiveLost, replacedNote, requireSameLibrary} from "@/manager/sync/known-machines"
import {placingThere} from "@/manager/sync/placing"
import type {PeerLink} from "@/manager/sync/peer-link"
import {StoreMark, withMark} from "@/manager/sync/store-mark"
import {historyFailure, isToldBy} from "@/manager/sync/ssh"
import {Hello, MachineOutcome, Peer} from "@/manager/sync/types"
import {ConfirmAnswer} from "@/manager/sync/wire"
import {ChangeId, Content, ContentHash} from "@/manager/types"

export interface SessionDeps {
    readonly layout: Layout
    readonly journal: Journal
    readonly transfer: TransferDeps
    readonly now: () => Date
    /** How many milliseconds a fetch or push of history may take. */
    readonly gitMs: number
}

/**
 * Nothing here rejects because of the other machine: that ends the work with it, or only the part that failed. It rejects if
 * this machine is in trouble, since that would stop the work with the others too.
 */
export interface Session {
    /** Whether more can be done with the machine. */
    isOpen(): boolean
    isArchive(): boolean
    /** What is known of it now, for the list of known machines. */
    peer(): Peer
    /** Asks who it is. Has to come first. */
    greet(): Promise<void>
    /** Takes the one that answered for the one that is meant, if that is possible. `others` are the other machines that are known. */
    recognize(others: readonly Peer[]): Promise<void>
    /** Fetches its history, and gives the head that was received; null if there is none. */
    receive(): Promise<ChangeId | null>
    /** Fetches those of the contents that it has. */
    fetch(contents: readonly Content[]): Promise<void>
    /** Whether it said of a content that it has it, whatever came of that, or could not be asked, which is told as its problem. */
    mayHave(hash: ContentHash): boolean
    /** Whether it said that it has a content, and what came of that was damaged. */
    hasSpoiled(hash: ContentHash): boolean
    /** What it refused though our store seems to hold it. Most likely our copy is damaged. */
    readonly doubtful: ReadonlySet<ContentHash>
    /** Sends those of the contents that it lacks and we have. If it is an archive, what it holds of them is noted. */
    send(contents: readonly Content[]): Promise<void>
    /**
     * Has it read these contents now, and gives those that it found sound. Only this shows that we can let go of our own copy. Empty if it
     * is no archive, at the end of the reading too, or is not open, or if both machines have one store folder. If it fails on the way, what
     * it had answered before counts. Rejects also if this machine cannot find out about its own store: then nothing is confirmed. With no
     * contents it is still asked whether both have one store folder.
     */
    confirm(contents: readonly Content[]): Promise<ReadonlySet<ContentHash>>
    /** Whether an answer to `confirm` has shown that both machines have one store folder. What is removed here is then gone there too. */
    sharesStore(): boolean
    /** Has it take in our history up to this change. */
    deliver(head: ChangeId): Promise<void>
    /** Ends the work with it, as something is wrong with what came from it. That is told beside what was wrong before. */
    refuse(problem: string): void
    /** Notes that all was done with it that could be. Until then it does not count as synced. */
    close(): void
    /** `head` is our own. */
    outcome(head: ChangeId): Promise<MachineOutcome>
}

const plural = (n: number): string => n === 1 ? 'One file of audio' : `${n} files of audio`

/** Whether an error is about this machine and not about the other one. */
function isOwn(peer: Peer, error: unknown): boolean {
    return !(error instanceof ManagerError) || (!isToldBy(peer, error)
        && ['COMMAND_FAILED', 'TOOL_MISSING', 'BAD_RECORD', 'FOLDER_UNAVAILABLE', 'NO_LIBRARY', 'LOCKED'].includes(error.code))
}

/** Tells of trouble with this machine itself, and of what was done before it. */
function requireNotOwn({problem, isOwn: isOurs}: Trouble, moved: number): void {
    if (problem !== null && isOurs) {
        throw moved === 0 ? problem : new ManagerError(problem.code, `${problem.message}. ${plural(moved)} had been moved before that, `
            + 'and will not be moved again', problem.details)
    }
}

export function createSession(known: Peer, link: PeerLink, deps: SessionDeps): Session {
    const {layout, journal, transfer} = deps
    const {store} = transfer
    let peer = known
    let hello: Hello | null = null
    let [isOver, reached, isRecognized, sharesStore] = [false, false, false, false]
    let [problem, note]: (string | null)[] = [null, null]
    let receivedHead: ChangeId | null = null
    let delivered = false
    /** Whether it has taken in what an earlier sync has left there, when it was stopped. */
    let isCleared = false
    let [audioFetched, audioSent] = [0, 0]
    const offered = new Set<ContentHash>()
    /** What it said of these is known, whether it has them or not. */
    const answered = new Set<ContentHash>()
    const unconfirmed = new Set<ContentHash>()
    /** What came damaged or not at all. It is not asked for again from this machine in this sync. */
    const failed = new Set<ContentHash>()
    const [spoiled, doubtful] = [new Set<ContentHash>(), new Set<ContentHash>()]

    function tell(what: string): void {
        problem = problem ?? what
        peer = {...peer, problem}
    }

    function refuse(what: string): void {
        problem = problem === null ? what : `${problem}. Beside that: ${what}`
        peer = {...peer, problem}
        isOver = true
    }

    /** Does work with the machine, and ends all of it if that fails, unless `isMinor` says that the rest can go on. */
    async function trying(work: () => Promise<void>, isMinor: (error: ManagerError) => boolean = () => false): Promise<void> {
        if (isOver) {
            return
        }
        try {
            await work()
        } catch (e) {
            if (!(e instanceof ManagerError) || isOwn(peer, e)) {
                throw e
            }
            tell(e.message)
            isOver = !isMinor(e)
        }
    }

    /** Trouble with audio keeps no history back, unless the machine is out of reach. */
    const isAboutAudio = (error: ManagerError): boolean => error.code !== 'UNREACHABLE'

    const isOpen = (): boolean => !isOver && hello !== null

    const requireHello = (): Hello => {
        if (hello === null) {
            throw new Error(`${peer.address} was not asked who it is`)
        }
        return hello
    }

    async function identify({machine, received}: Hello, others: readonly Peer[]): Promise<void> {
        const same = others.find(other => other.machine.id === machine.id)
        if (same) {
            throw new ManagerError('PEER_FAILED', `At ${peer.address} the machine ${JSON.stringify(machine.name)} answers, which is known `
                + `here at ${same.address} already. Forget one of the two with: sample-library disconnect <address>`)
        }
        if (machine.id === peer.machine.id) {
            const lost = archiveLost(peer, machine)
            const {delivered: earlier} = peer
            // It was restored from a backup, for example. What it has not got any more was not sent.
            const isThere = earlier !== null && received !== null && await hasAll(received, earlier)
            peer = {...peer, machine, ...isThere ? {} : {delivered: null, applied: false}}
            note = lost || null
            return
        }
        note = replacedNote(peer, machine)
        peer = {...peer, machine, delivered: null, applied: false}
    }

    async function noteArchived(change: (held: Set<ContentHash>) => void): Promise<void> {
        const {id} = peer.machine
        const held = new Set((await loadArchived(layout, id)).hashes)
        change(held)
        await saveArchived(layout, id, held)
    }

    async function sendLacking(contents: readonly Content[]): Promise<void> {
        const lacking = await link.lacking(contents)
        const lacks = new Set(lacking.map(({hash}) => hash))
        const {archive} = peer.machine
        if (archive) {
            // It was asked about everything, so its answer is all that is known.
            const held = contents.map(({hash}) => hash).filter(hash => !lacks.has(hash))
            await saveArchived(layout, peer.machine.id, new Set(held))
        }
        // Once in a sync is enough: what is damaged here is so the second time too.
        const ours = (await storedOf(store, lacking.filter(({hash}) => !unconfirmed.has(hash)))).held
        if (ours.length === 0) {
            if (!isCleared) {
                await link.adopt([])
                isCleared = true
            }
            return
        }
        // Sending begins with that.
        isCleared = true
        // Until it has confirmed them.
        ours.forEach(({hash}) => unconfirmed.add(hash))
        const {head: theirs} = requireHello()
        // An archive is sent audio before its history is fetched, so that can be unknown yet.
        const isKnown = [...(await journal.received()).values()].includes(theirs) || theirs === await journal.head()
        const {confirmed, unconfirmed: left, ...trouble} =
            await sendAudio(link, ours, {...transfer, stillToPlace: placingThere(journal, isKnown ? theirs : null, lacks, peer.machine.id)})
        confirmed.forEach(({hash}) => unconfirmed.delete(hash))
        audioSent += confirmed.length
        if (archive && confirmed.length > 0) {
            await noteArchived(held => confirmed.forEach(({hash}) => held.add(hash)))
        }
        requireNotOwn(trouble, confirmed.length)
        if (left.length > 0) {
            if (trouble.problem === null) {
                left.forEach(({hash}) => doubtful.add(hash))
            }
            tell(trouble.problem?.message ?? `${plural(left.length)} did not arrive whole on ${peer.address}. Most likely the stored `
                + 'copy on this machine is damaged; this finds it: sample-library check')
        }
        isOver = trouble.problem?.code === 'UNREACHABLE' && left.length > 0
    }

    async function fetchOffered(contents: readonly Content[]): Promise<void> {
        const lacks = new Set((await link.lacking(contents)).map(({hash}) => hash))
        contents.forEach(({hash}) => answered.add(hash))
        const wanted = contents.filter(({hash}) => !lacks.has(hash))
        if (wanted.length === 0) {
            return
        }
        wanted.forEach(({hash}) => {
            offered.add(hash)
            // Until it is here.
            failed.add(hash)
        })
        const {fetched, lacking, ...trouble} = await fetchAudio(link, wanted, transfer)
        fetched.forEach(({hash}) => failed.delete(hash))
        audioFetched += fetched.length
        requireNotOwn(trouble, fetched.length)
        if (lacking.length > 0) {
            if (trouble.problem === null) {
                lacking.forEach(({hash}) => spoiled.add(hash))
            }
            tell(trouble.problem?.message ?? `${plural(lacking.length)} did not arrive whole from ${peer.address}. Most likely the `
                + 'stored copy there is damaged; run this on that machine to find it: sample-library check')
        }
        isOver = trouble.problem?.code === 'UNREACHABLE' && lacking.length > 0
    }

    /** The answer of the machine that this session is with, or what to tell if it is not that one which is asked now. */
    async function confirmBatch(batch: readonly Content[], mark: string): Promise<ConfirmAnswer | string> {
        try {
            const answer = await link.confirm(batch, mark)
            return answer.machine.id === peer.machine.id ? answer : anotherAnswers()
        } catch (e) {
            // This machine itself, or a copy of it: it refuses to answer.
            if (e instanceof ManagerError && isToldBy(peer, e) && e.details.includes(MARKS.sameId)) {
                return `${anotherAnswers()}. ${e.message}`
            }
            throw e
        }
    }

    /** Adds to `confirmed` after each batch, so that a connection that breaks costs only one. */
    async function askToConfirm(contents: readonly Content[], confirmed: Set<ContentHash>, mark: StoreMark): Promise<void> {
        const batches = toBatches(unique(contents), transfer.limits ?? DEFAULT_LIMITS)
        for (const batch of batches.length > 0 ? batches : [[]]) {
            const answer = await confirmBatch(batch, mark.name)
            await mark.requireThere()
            if (typeof answer !== 'string' && answer.sharesStore) {
                confirmed.clear()
                sharesStore = true
                tell(`This library and that of ${peer.address} use one store folder, on this machine ${layout.store}, so there is only one copy `
                    + 'of the audio. So no stored audio was removed, whatever other archives have: it would be gone from there too. Give each library '
                    + 'a store folder of its own')
                return
            }
            if (typeof answer === 'string' || !answer.machine.archive) {
                // Then what was said before is not worth anything either.
                confirmed.clear()
                if (typeof answer === 'string') {
                    refuse(answer)
                }
                return
            }
            answer.sound.forEach(hash => confirmed.add(hash))
        }
    }

    /** Whether a head of the other machine contains one of ours. */
    async function hasAll(theirs: ChangeId, ours: ChangeId): Promise<boolean> {
        try {
            return await journal.contains(theirs, ours)
        } catch (e) {
            // Made there since its history was fetched.
            if (e instanceof ManagerError && e.code === 'NOT_FOUND') {
                return false
            }
            throw e
        }
    }

    const anotherAnswers = (): string => `Another machine answers at ${peer.address} than at the beginning of this sync`

    function refusedByThem(error: ManagerError): string {
        const {address} = peer
        return isOlder(error)
            ? `${address} has had changes from this machine that this one lacks now: perhaps this library was restored from a backup. Run `
                + `this on ${address}: sample-library sync. Then run it here again. (${error.message})`
            : `${address} refuses the history of this machine: ${error.message}. If this machine cannot be put in order, have it join `
                + 'the library again, into a new folder, through a machine whose history is in order: sample-library join <address> --to '
                + '<new folder>. Then take over what was not sent yet from the old folder with: sample-library import <old folder>. That skips files with names '
                + 'that other programs use, such as .asd, also if they are samples: give those another name in the old folder first'
    }

    return {
        isOpen,
        isArchive: () => peer.machine.archive,
        sharesStore: () => sharesStore,
        peer: () => peer,
        mayHave: hash => offered.has(hash) || (reached && problem !== null && !answered.has(hash)),
        hasSpoiled: hash => spoiled.has(hash),
        doubtful, refuse,
        close() {
            if (isRecognized) {
                peer = {...peer, lastSync: deps.now().toISOString(), problem}
            }
        },
        greet: () => trying(async () => {
            let answer: Hello
            try {
                answer = await link.hello()
            } catch (e) {
                // With another version it has answered too, only not what was asked.
                reached = e instanceof ManagerError
                    && (isToldBy(peer, e) || e.details.includes(MARKS.protocol) || e.details.includes(MARKS.format))
                throw e
            }
            reached = true
            await requireSameLibrary(journal, peer, answer)
            hello = answer
        }),
        recognize: others => trying(async () => {
            await identify(requireHello(), others)
            isRecognized = true
            // What an earlier sync has fetched and not put in the store, before it was stopped.
            await store.adopt(fetchedFrom(layout, peer.machine.id))
        }),
        async receive() {
            await trying(async () => {
                const {head, journal: folder} = requireHello()
                const {id} = peer.machine
                if ((await journal.received()).get(id) === head) {
                    receivedHead = head
                    return
                }
                try {
                    receivedHead = await journal.receive({
                        kind: 'ssh', address: peer.address, journal: folder, ssh: await link.ssh(),
                        limits: historyFailure(peer, 'fetch', deps.gitMs),
                    }, id)
                } catch (e) {
                    if (!(e instanceof ManagerError) || !isOlder(e)) {
                        throw e
                    }
                    // It gets all that it has lost from here, and can be synced with again once it has merged that.
                    tell(`${peer.address} lacks changes that it had before: perhaps it was restored from a backup. It gets them from this `
                        + `machine now. To take them in, run this there: sample-library sync. Then sync here again`)
                }
            })
            return receivedHead
        },
        fetch: contents => trying(async () => {
            const wanted = contents.filter(({hash}) => !failed.has(hash))
            if (wanted.length > 0) {
                await fetchOffered(wanted)
            }
        }, isAboutAudio),
        send: contents => trying(async () => {
            if (contents.length > 0) {
                await sendLacking(contents)
            }
        }, isAboutAudio),
        async confirm(contents) {
            const confirmed = new Set<ContentHash>()
            if (isOpen() && peer.machine.archive) {
                await trying(() => withMark(layout.store, link.asker, mark => askToConfirm(contents, confirmed, mark)), isAboutAudio)
            }
            return confirmed
        },
        deliver: head => trying(async () => {
            // Asked again, since the place to deliver to is only for now.
            const now = await link.hello()
            if (now.machine.id !== peer.machine.id) {
                throw new ManagerError('PEER_FAILED', anotherAnswers())
            }
            // Also if its library has all of this already: only from what was delivered does it know that its changes are here.
            if (now.received !== head) {
                await journal.deliver(head, {
                    address: peer.address, journal: now.journal, ssh: await link.ssh(), limits: historyFailure(peer, 'push', deps.gitMs),
                }, now.inbox)
                try {
                    await link.accept(now.inbox)
                } catch (e) {
                    throw e instanceof ManagerError && e.code === 'JOURNAL_REFUSED'
                        ? new ManagerError(e.code, refusedByThem(e), e.details) : e
                }
            }
            delivered = true
            peer = {...peer, delivered: head, applied: await hasAll(now.head, head)}
        }),
        async outcome(head) {
            const {address, machine: {name}, applied} = peer
            return {
                name, address, reached, problem, note, audioFetched, audioSent, audioUnconfirmed: unconfirmed.size,
                received: receivedHead !== null && await journal.contains(head, receivedHead),
                delivered, applied: delivered && applied,
            }
        },
    }
}
