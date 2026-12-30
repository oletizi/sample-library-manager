/**
 * Making this machine a member of a library that another one has. The library data is made under a temporary name, with the
 * history, the other machine and an empty folder, and gets its name at once. From there on it is a sync like any other, but for
 * what an older copy of the samples can save. The one thing that it can record in the history is which folders this machine holds.
 */
import {randomUUID} from "node:crypto"
import {lstat, mkdir, readdir, realpath, rename, rm, stat} from "node:fs/promises"
import path from "node:path"

import {ManagerError} from "@/manager/errors"
import {freeBytesOf, removeCopies} from "@/manager/file-cloner"
import {deviceOf, flushPath} from "@/manager/files"
import {saveState} from "@/manager/folder-state"
import {chosenFolders, isSameChoice, namesOf, planChoice} from "@/manager/holding/chosen"
import {Rules} from "@/manager/holding/rules"
import {createJournalFrom, Journal} from "@/manager/journal/git-journal"
import {
    aboutUnfinished, dropJoining, Joining, partialOf, saveJoining, unfinishedJoin, UnfinishedJoin,
} from "@/manager/joining-file"
import {dataLayout, Layout, layoutFor, onOtherDisk, statsIfAny} from "@/manager/layout"
import {exists, flushTree, makingLock, probeDisk, requireAccepted, requireOneDisk} from "@/manager/library-init"
import {openParts} from "@/manager/library-parts"
import {LibraryStatus} from "@/manager/library-status"
import {withLock} from "@/manager/lock"
import {loadMachine, requireMachineName, saveMachine} from "@/manager/machine-file"
import {LibraryDeps, openSyncing, SampleLibrary} from "@/manager/sample-library"
import {isSkipped} from "@/manager/skipped-files"
import {GIT_MS} from "@/manager/sync/limits"
import {neededNow} from "@/manager/sync/needed"
import {Reading, requireOldFolder, TakenAudio, takeOldAudio} from "@/manager/sync/old-audio"
import {createPeerLink} from "@/manager/sync/peer-link"
import {savePeers} from "@/manager/sync/peers"
import {historyFailure} from "@/manager/sync/ssh"
import {Hello, MachineIdentity, PeerAddress, SyncProgress, SyncReport} from "@/manager/sync/types"
import {ChangeId, LibraryPath} from "@/manager/types"

export type {Reading, TakenAudio} from "@/manager/sync/old-audio"

export interface JoinOptions {
    /** If a join that was not finished is run again with another name, that takes its place, unless `keepsName` is there. */
    readonly machineName: string
    /** Nobody chose the name, so a join that goes on keeps the one that it had. */
    readonly keepsName?: boolean
    /** This machine is set up for the library in the folder, if there is one: then it is a member, whatever a join has left. */
    readonly isSetUp?: boolean
    /** Go on although the disk cannot share blocks, so that everything takes twice its space. */
    readonly acceptDoubleSpace: boolean
    /** An older copy of the samples to take audio from, which need not be fetched then. It is only read. */
    readonly audioFrom?: string
    /**
     * The folders of the library that this machine is to hold, and no others; all of it if this is absent or empty. If a join that was
     * not finished is run again, it goes on with those that it was begun with, and is refused with any others.
     */
    readonly hold?: readonly LibraryPath[]
    /** Called when a join goes on with folders that were chosen when it was begun, and that `hold` does not name now. */
    readonly onHeldAsBegun?: (folders: readonly LibraryPath[]) => void
    /** Called after each batch of audio that is fetched. */
    readonly onProgress?: (step: SyncProgress) => void
    /** Called before the files of the older copy are read that can be of use, which can take long. Not called if there is none. */
    readonly onReading?: (files: Reading) => void
    /** Called before anything is left that has to be told of, and each time that a join goes on. If it fails, nothing is made. */
    readonly onBegin?: () => Promise<void>
    /** Called if a join that had begun is refused, and nothing of it is left, so that it cannot go on: takes back what `onBegin` did. */
    readonly onWithdrawn?: () => Promise<void>
    /**
     * Called with the sample folder when all else is done, to note where the library is. As long as this has not ended well, the
     * same join can be run again and goes on.
     */
    readonly remember?: (folder: string) => Promise<void>
}

export interface Joined {
    readonly library: SampleLibrary
    /** Of the first sync. Its `affected` is how many samples are in the folder as they should be. */
    readonly report: SyncReport
    /** What came from the older copy; null if none was given. */
    readonly taken: TakenAudio | null
    /** How many samples the library has, and how many of them do not belong on this machine. */
    readonly samples: number
    readonly notHeld: LibraryStatus['notHeld']
    /** Which folders this machine holds. Empty if it holds everything. */
    readonly holding: Rules
    readonly machine: MachineIdentity
}

/** Where everything will be for a sample folder that need not be there yet. Refuses one that is a disk of its own. Writes nothing. */
export async function joinTarget(to: string): Promise<Layout> {
    const wanted = path.resolve(to)
    const above = path.dirname(wanted)
    if (!(await statsIfAny(stat, above))?.isDirectory()) {
        throw new ManagerError('NOT_FOUND', `There is no folder ${above} to make the sample folder in`, [above])
    }
    if (await statsIfAny(stat, wanted) === null) {
        return layoutFor(path.join(await realpath(above), path.basename(wanted)))
    }
    const layout = layoutFor(await realpath(wanted))
    const {folder, data} = layout
    if (await deviceOf(folder) !== await deviceOf(path.dirname(data))) {
        throw new ManagerError('FOLDER_UNAVAILABLE', `${onOtherDisk(folder, data).message}. To have the library on the disk of ${folder}, `
            + `name a new folder on it with --to, such as ${path.join(folder, 'Samples')}`, [folder, data])
    }
    return layout
}

async function requireNoLibrary(layout: Layout): Promise<void> {
    const {folder, data} = layout
    if (await exists(layout)) {
        throw new ManagerError('ALREADY_EXISTS', `${folder} is a library already: ${data} exists. If it is the one that this machine works `
            + 'with, this exchanges changes with other machines: sample-library sync. To join another one, name a new folder with --to', [data])
    }
}

/** Refuses a folder with anything in it that other programs have not left, or something else in its place. */
async function requireEmpty({folder}: Layout): Promise<void> {
    const found = await statsIfAny(lstat, folder)
    if (found === null) {
        return
    }
    if (!found.isDirectory()) {
        throw new ManagerError('ALREADY_EXISTS', `${folder} is not a folder. Name a new or empty one with --to`, [folder])
    }
    if (!(await readdir(folder, {withFileTypes: true})).every(isSkipped)) {
        throw new ManagerError('ALREADY_EXISTS', `${folder} is not empty, and a library can only be joined into a new or empty folder. If `
            + 'this is an older copy of the samples, name a new folder with --to, and give this one with --audio-from', [folder])
    }
}

/** Refuses to go on with a join through another machine than the one that it was begun with. */
function requireSame(layout: Layout, left: UnfinishedJoin, {address}: PeerAddress, {library, machine}: Hello): void {
    const isOtherLibrary = library !== left.library
    if (isOtherLibrary || machine.id !== left.machine.id) {
        throw new ManagerError('ALREADY_EXISTS', aboutUnfinished(layout, left, `${address} is ${isOtherLibrary
            ? 'a machine with another library' : `another machine, ${JSON.stringify(machine.name)}`}`), [left.dir])
    }
}

/** Refuses to go on with other folders than those that the join was begun with. None now means those. */
function requireSameFolders(layout: Layout, left: UnfinishedJoin, chosen: readonly LibraryPath[] | null): void {
    if (chosen !== null && !isSameChoice(chosen, left.hold)) {
        throw new ManagerError('ALREADY_EXISTS', aboutUnfinished(layout, left, `It was begun ${left.hold === null
            ? 'without --hold, for the whole library' : `with --hold for ${namesOf(left.hold)}`}, and now other folders were given: `
            + namesOf(chosen)), [left.dir])
    }
}

/** Records that this machine holds only the chosen folders. If that is refused, all that the join has made is removed. */
async function recordChoice(folders: readonly LibraryPath[], journal: Journal, head: ChangeId, id: string, layout: Layout,
                            withdraw: () => Promise<void>): Promise<void> {
    let change: ReturnType<typeof planChoice>
    try {
        change = planChoice(folders, id, {records: await journal.records(head), folder: layout.folder})
    } catch (e) {
        if (e instanceof ManagerError && (e.code === 'NOT_FOUND' || e.code === 'BAD_PATH')) {
            // Why it is refused is the error to report. What stays is removed by the next join.
            await withdraw().catch(() => undefined)
        }
        throw e
    }
    await journal.commit(head, change.meta, change.delta)
}

/** Makes the library with its history, but without its audio, and gives it its name. */
async function makeMember(peer: PeerAddress, hello: Hello, asked: Joining, layout: Layout, {onBegin, onWithdrawn}: JoinOptions,
                          {runner, now, ssh, freeBytes, limits = {}}: LibraryDeps): Promise<void> {
    const {folder, data} = layout
    const partial = partialOf(layout)
    const at = dataLayout(partial)
    const {id, name, acceptDoubleSpace, library, hold} = asked
    const {machine: theirs, journal: from} = hello
    const link = createPeerLink(peer, id, {runner, ssh, limits: limits.answers})
    await withLock(makingLock(layout), 'joining a library', async () => {
        const isThere = await exists(layout)
        const left = await unfinishedJoin(layout)
        if (isThere || (left !== null && left.id !== id)) {
            if (isThere) {
                await rm(makingLock(layout), {force: true})
            }
            throw new ManagerError('LOCKED', `Another join into ${folder} was at work just now. See what came of that before you join again`,
                [folder])
        }
        await requireEmpty(layout)
        if (left === null) {
            await removeCopies(runner, partial)
            await mkdir(partial)
            try {
                const sharesBlocks = await probeDisk(folder, partial, acceptDoubleSpace, runner, freeBytes)
                await saveMachine(at.machine, {version: 2, id, name, sharesBlocks, archive: false})
                await onBegin?.()
            } catch (e) {
                // The first error is the one to report. Nothing tells of a join yet, so what stays is removed by the next one.
                await removeCopies(runner, partial).catch(() => undefined)
                throw e
            }
        } else {
            const machine = await loadMachine(at.machine)
            requireAccepted(folder, machine.sharesBlocks, acceptDoubleSpace)
            await onBegin?.()
            await saveMachine(at.machine, {...machine, name})
        }
        await saveJoining(at.joining, asked)

        // Of a history that did not come to its end nothing can be used.
        await removeCopies(runner, at.journal)
        const {journal, head} = await createJournalFrom(runner, at.journal, {id, name}, now, {
            kind: 'ssh', address: peer.address, journal: from, ssh: await link.ssh(), limits: historyFailure(peer, 'fetch', limits.gitMs ?? GIT_MS),
        })
        if (await journal.firstChange() !== library) {
            throw new ManagerError('JOURNAL_REFUSED', `The library on ${peer.address} was replaced by another one meanwhile. Try again`, [head])
        }
        if (hold !== null) {
            // Before any audio is fetched, and in the same moment as the library gets its name.
            await recordChoice(hold, journal, head, id, layout, async () => {
                // First what tells of a join: without it, whatever stays if this is cut off is removed by the next one.
                await rm(at.joining, {force: true})
                await flushPath(partial)
                await removeCopies(runner, partial)
                await onWithdrawn?.()
                // Last, as from then on another join can begin. Elsewhere it goes only once the library exists: of three joins at the same
                // moment, one could have opened the removed file while another locks a new one, and both would build. That is accepted
                // here, so that a mistyped name leaves nothing. The folder is still empty, so all that can be spoilt is a join.
                await rm(makingLock(layout), {force: true})
            })
        }
        await savePeers(at.peers, [{...peer, machine: theirs, lastSync: null, delivered: null, applied: false, problem: null}])
        // It applies no change, so that every sample is still to be placed.
        await saveState(at.state, {applied: null, entries: new Map()})
        await flushTree(at.journal)
        await flushPath(partial)

        await requireEmpty(layout)
        // Before the library: one without its folder could not be opened.
        await mkdir(folder, {recursive: true})
        await requireOneDisk(layout)
        await rename(partial, data)
        await flushPath(path.dirname(data))
        // It may go now that the library exists: whoever locks it finds that and stops.
        await rm(makingLock(layout), {force: true})
    })
}

/** An error of a join that has not come to its end. Which command finishes it is not what other commands say in that place. */
function ofJoin(error: unknown): unknown {
    return error instanceof ManagerError && error.code === 'RECORDED_NOT_APPLIED'
        ? new ManagerError('COMMAND_FAILED', `The library is here, but its sample folder could not be filled, because of this: `
            + `${error.details[0]}. Once that is put right, run the same join again`, error.details.slice(1)) : error
}

/** Brings the audio and fills the folder. Goes on where an earlier run has stopped. */
async function complete(peer: PeerAddress, layout: Layout, old: string | null, asked: Joining | null, options: JoinOptions,
                        deps: LibraryDeps): Promise<Joined> {
    const {onProgress, onReading, onBegin, remember} = options
    return withLock(layout.syncLock, 'joining a library', async () => {
        if (await unfinishedJoin(layout) === null) {
            // Another run has finished it since this one looked.
            await requireNoLibrary(layout)
        }
        const machine = await loadMachine(layout.machine)
        if (asked !== null) {
            await onBegin?.()
            await saveMachine(layout.machine, {...machine, name: asked.name})
            await saveJoining(layout.joining, asked)
        }
        const {library, syncing} = await openSyncing(layout.folder, deps)
        // It can have another address now than when the join was begun.
        const {machine: {id}} = await syncing.connectLocked(peer)
        const taken = old === null ? null : await withLock(layout.lock, 'taking audio from an older copy', async () => {
            const {journal, store} = await openParts(layout.folder, deps.runner, deps.now)
            return takeOldAudio(old, await neededNow(journal, machine.id), {
                runner: deps.runner, layout, store, sharesBlocks: machine.sharesBlocks, freeBytes: deps.freeBytes ?? freeBytesOf,
                stillToPlace: syncing.stillToPlace, limits: deps.limits?.transfer,
            }, onReading)
        })
        const report = await syncing.syncLocked({machines: [id], onProgress})
        const {samples, notHeld, waiting} = await library.status()
        const identity = await library.machine()
        // Still there if the join was interrupted just after the library got its name.
        await rm(makingLock(layout), {force: true})
        await remember?.(layout.folder)
        // Last, so that after an interruption all of this is done again.
        await dropJoining(layout)
        return {
            library, report: {...report, affected: samples - notHeld.samples - waiting.length}, taken, samples, notHeld,
            holding: await library.holding(), machine: identity,
        }
    }).catch(e => {
        throw ofJoin(e)
    })
}

/**
 * Makes this machine a member of the library that the machine at an address has, with an ID of its own and the samples in the
 * folder `to`, which must be new or empty. If it is interrupted or fails, it goes on when it is run again, with the ID that it had.
 * ALREADY_EXISTS if the folder is a library or not empty, or if another join was begun there, also one with other folders to hold.
 * LOCKED if one is at work there. NOT_FOUND, with nothing left behind, if the library has no such folder to hold.
 *
 * If it resolves, this machine is a member, and trouble that the first sync had with the other machine is in the report: `sync` goes
 * on from there. If it rejects, the join has to be run again. That can be because of this machine, or because the other one could
 * not be asked, also when the library is there already.
 */
export async function joinLibrary(peer: PeerAddress, to: string, options: JoinOptions, deps: LibraryDeps): Promise<Joined> {
    const layout = await joinTarget(to)
    const chosen = chosenFolders(options.hold)
    const old = options.audioFrom === undefined ? null : await requireOldFolder(options.audioFrom, layout)
    const left = await unfinishedJoin(layout)
    const name = left !== null && options.keepsName ? left.name : options.machineName
    requireMachineName(name)
    if (left === null) {
        await requireNoLibrary(layout)
    }
    if (!left?.isMember) {
        await requireEmpty(layout)
    }
    const id = left?.id ?? randomUUID()
    // Before anything is made, so that a wrong address leaves nothing.
    const hello = await createPeerLink(peer, id, {runner: deps.runner, ssh: deps.ssh, limits: deps.limits?.answers}).hello()
    if (left !== null) {
        if (options.isSetUp && hello.machine.id !== left.machine.id) {
            await requireNoLibrary(layout)
        }
        requireSame(layout, left, peer, hello)
        requireSameFolders(layout, left, chosen)
        if (chosen === null && left.hold !== null) {
            options.onHeldAsBegun?.(left.hold)
        }
    }
    const {library, machine} = hello
    const asked: Joining = {
        version: 2, id, library, machine, address: peer.address, program: peer.program, name,
        audioFrom: options.audioFrom === undefined ? null : path.resolve(options.audioFrom), acceptDoubleSpace: options.acceptDoubleSpace,
        hold: left === null ? chosen : left.hold,
    }
    if (!left?.isMember) {
        await makeMember({address: peer.address, program: peer.program}, hello, asked, layout, options, deps)
    }
    return complete(peer, layout, old, left?.isMember ? asked : null, options, deps)
}
