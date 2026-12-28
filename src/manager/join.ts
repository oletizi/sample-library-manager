/**
 * Making this machine a member of a library that another one has. The library data is made under a temporary name, with the
 * history, the other machine and an empty folder, and gets its name at once. From there on it is a sync like any other, but for
 * what an older copy of the samples can save. Nothing is recorded in the history that all machines share.
 */
import {randomUUID} from "node:crypto"
import {lstat, mkdir, readdir, realpath, rename, rm, stat} from "node:fs/promises"
import path from "node:path"
import {shellWord} from "@/manager/addresses"
import {ManagerError} from "@/manager/errors"
import {freeBytesOf, removeCopies} from "@/manager/file-cloner"
import {flushPath} from "@/manager/files"
import {isIgnored} from "@/manager/folder-scanner"
import {saveState} from "@/manager/folder-state"
import {createJournalFrom} from "@/manager/journal/git-journal"
import {
    dropJoining, partialOf, saveJoining, unfinishedJoin, UnfinishedJoin,
} from "@/manager/joining-file"
import {dataLayout, Layout, layoutFor, statsIfAny} from "@/manager/layout"
import {exists, flushTree, makingLock, probeDisk, requireAccepted, requireOneDisk} from "@/manager/library-init"
import {openParts} from "@/manager/library-parts"
import {withLock} from "@/manager/lock"
import {loadMachine, requireMachineName, saveMachine} from "@/manager/machine-file"
import {LibraryDeps, openSyncing, SampleLibrary} from "@/manager/sample-library"
import {liveContents} from "@/manager/sync/contents"
import {GIT_MS} from "@/manager/sync/limits"
import {requireOldFolder, TakenAudio, takeOldAudio} from "@/manager/sync/old-audio"
import {createPeerLink} from "@/manager/sync/peer-link"
import {savePeers} from "@/manager/sync/peers"
import {historyFailure} from "@/manager/sync/ssh"
import {Hello, PeerAddress, SyncProgress, SyncReport} from "@/manager/sync/types"

export type {TakenAudio} from "@/manager/sync/old-audio"

export interface JoinOptions {
    /** If a join that was not finished is run again with another name, that takes its place. */
    readonly machineName: string
    /** Go on although the disk cannot share blocks, so that everything takes twice its space. */
    readonly acceptDoubleSpace: boolean
    /** An older copy of the samples to take audio from, which need not be fetched then. It is only read. */
    readonly audioFrom?: string
    /** Called after each batch of audio that is fetched. */
    readonly onProgress?: (step: SyncProgress) => void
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
}

/** Where everything will be for a sample folder that need not be there yet. Writes nothing. */
export async function joinTarget(to: string): Promise<Layout> {
    const wanted = path.resolve(to)
    const above = path.dirname(wanted)
    if (!(await statsIfAny(stat, above))?.isDirectory()) {
        throw new ManagerError('NOT_FOUND', `There is no folder ${above} to make the sample folder in`, [above])
    }
    return layoutFor(await statsIfAny(stat, wanted) ? await realpath(wanted) : path.join(await realpath(above), path.basename(wanted)))
}

async function requireNoLibrary(layout: Layout): Promise<void> {
    const {folder, data} = layout
    if (await exists(layout)) {
        throw new ManagerError('ALREADY_EXISTS', `${folder} is a library already: ${data} exists. If it is the one that this machine works `
            + 'with, this exchanges changes with other machines: sample-library sync. To join another one, name a new folder with --to', [data])
    }
}

/** Refuses a folder with anything in it, or something else in its place. */
async function requireEmpty({folder}: Layout): Promise<void> {
    const found = await statsIfAny(lstat, folder)
    if (found === null) {
        return
    }
    if (!found.isDirectory()) {
        throw new ManagerError('ALREADY_EXISTS', `${folder} is not a folder. Name a new or empty one with --to`, [folder])
    }
    if (!(await readdir(folder, {withFileTypes: true})).every(isIgnored)) {
        throw new ManagerError('ALREADY_EXISTS', `${folder} is not empty, and a library can only be joined into a new or empty folder. If `
            + 'this is an older copy of the samples, name a new folder with --to, and give this one with --audio-from', [folder])
    }
}

/** What to do about an unfinished join that is in the way of another one. */
export function aboutUnfinished({folder}: Layout, {dir, isMember, machine, address, program}: UnfinishedJoin): string {
    const again = `sample-library join ${address} --program ${shellWord(program)} --to ${shellWord(folder)}`
    return `There is an unfinished join in ${dir}, of the library on ${JSON.stringify(machine.name)} (${address}). To go on with it, run it `
        + `again as it was: ${again}. To give it up, move ${dir}${isMember ? ` and ${folder}` : ''} away first`
}

/** Refuses to go on with a join through another machine than the one that it was begun with. */
function requireSame(layout: Layout, left: UnfinishedJoin, {address}: PeerAddress, {library, machine}: Hello): void {
    const isOtherLibrary = library !== left.library
    if (isOtherLibrary || machine.id !== left.machine.id) {
        throw new ManagerError('ALREADY_EXISTS', `${aboutUnfinished(layout, left)}. ${address} is ${isOtherLibrary
            ? 'a machine with another library' : `another machine, ${JSON.stringify(machine.name)}`}`, [left.dir])
    }
}

/** Makes the library with its history, but without its audio, and gives it its name. */
async function makeMember(peer: PeerAddress, hello: Hello, id: string, layout: Layout, {machineName: name, acceptDoubleSpace}: JoinOptions,
                          {runner, now, ssh, freeBytes, limits = {}}: LibraryDeps): Promise<void> {
    const {folder, data} = layout
    const partial = partialOf(layout)
    const at = dataLayout(partial)
    const {library, machine: theirs, journal: from} = hello
    const link = createPeerLink(peer, id, {runner, ssh, limits: limits.answers})
    await withLock(makingLock(layout), 'joining a library', async () => {
        await requireEmpty(layout)
        const left = await unfinishedJoin(layout)
        if (await exists(layout) || (left !== null && left.id !== id)) {
            throw new ManagerError('LOCKED', `Another join into ${folder} was at work just now. See what came of that before you join again`,
                [folder])
        }
        if (left === null) {
            await removeCopies(runner, partial)
            await mkdir(partial)
            try {
                const sharesBlocks = await probeDisk(folder, partial, acceptDoubleSpace, runner, freeBytes)
                await saveMachine(at.machine, {version: 2, id, name, sharesBlocks, archive: false})
            } catch (e) {
                // The first error is the one to report. Nothing tells of a join yet, so what stays is removed by the next one.
                await removeCopies(runner, partial).catch(() => undefined)
                throw e
            }
            await saveJoining(at.joining, {version: 1, id, library, machine: theirs, ...peer})
        }
        requireAccepted(folder, (await loadMachine(at.machine)).sharesBlocks, acceptDoubleSpace)

        // Of a history that did not come to its end nothing can be used.
        await removeCopies(runner, at.journal)
        const {journal, head} = await createJournalFrom(runner, at.journal, {id, name}, now, {
            kind: 'ssh', address: peer.address, journal: from, ssh: link.ssh, limits: historyFailure(peer, 'fetch', limits.gitMs ?? GIT_MS),
        })
        if (await journal.firstChange() !== library) {
            throw new ManagerError('JOURNAL_REFUSED', `The library on ${peer.address} was replaced by another one meanwhile. Try again`, [head])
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
    })
}

/** Brings the audio and fills the folder. Goes on where an earlier run has stopped. */
async function complete(peer: PeerAddress, layout: Layout, old: string | null, {machineName: name, onProgress, remember}: JoinOptions,
                        deps: LibraryDeps): Promise<Joined> {
    return withLock(layout.syncLock, 'joining a library', async () => {
        if (await unfinishedJoin(layout) === null) {
            // Another run has finished it since this one looked.
            await requireNoLibrary(layout)
        }
        const machine = await loadMachine(layout.machine)
        if (machine.name !== name) {
            await saveMachine(layout.machine, {...machine, name})
        }
        const {library, syncing} = await openSyncing(layout.folder, deps)
        // It can have another address now than when the join was begun.
        const {machine: {id}} = await syncing.connectLocked(peer)
        const taken = old === null ? null : await withLock(layout.lock, 'taking audio from an older copy', async () => {
            const {journal, store} = await openParts(layout.folder, deps.runner, deps.now)
            return takeOldAudio(old, liveContents(await journal.records()), {
                runner: deps.runner, layout, store, sharesBlocks: machine.sharesBlocks, freeBytes: deps.freeBytes ?? freeBytesOf,
                limits: deps.limits?.transfer,
            })
        })
        const report = await syncing.syncLocked({machines: [id], onProgress})
        const {samples, waiting} = await library.status()
        await remember?.(layout.folder)
        // It may go now that the library exists: whoever locks it finds that and stops.
        await rm(makingLock(layout), {force: true})
        // Last, so that after an interruption all of this is done again.
        await dropJoining(layout)
        return {library, report: {...report, affected: samples - waiting.length}, taken}
    })
}

/**
 * Makes this machine a member of the library that the machine at an address has, with an ID of its own and the samples in the
 * folder `to`, which must be new or empty. If it is interrupted or fails, it goes on when it is run again, with the ID that it had.
 * ALREADY_EXISTS if the folder is a library or not empty, or if another join was begun there. LOCKED if one is at work there.
 *
 * Once the library is there, trouble with the other machine is in the report, as with `sync`: the machine is a member then, and
 * `sync` goes on. Trouble with this machine is thrown.
 */
export async function joinLibrary(peer: PeerAddress, to: string, options: JoinOptions, deps: LibraryDeps): Promise<Joined> {
    requireMachineName(options.machineName)
    const layout = await joinTarget(to)
    const old = options.audioFrom === undefined ? null : await requireOldFolder(options.audioFrom, layout)
    const left = await unfinishedJoin(layout)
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
        requireSame(layout, left, peer, hello)
    }
    if (!left?.isMember) {
        await makeMember({address: peer.address, program: peer.program}, hello, id, layout, options, deps)
    }
    return complete(peer, layout, old, options, deps)
}
