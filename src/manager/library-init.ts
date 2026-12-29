import {randomUUID} from "node:crypto"
import {lstat, mkdir, readdir, rename, rm, stat} from "node:fs/promises"
import path from "node:path"
import {createBlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {createCloner, FreeBytes, probeBlockSharing, removeCopies} from "@/manager/file-cloner"
import {flushPath, mapLimited} from "@/manager/files"
import {DiskFile, FolderListing, listFolder, requireNoneGone} from "@/manager/folder-scanner"
import {FolderEntry, saveState} from "@/manager/folder-state"
import {createJournal} from "@/manager/journal/git-journal"
import {aboutUnfinished, partialOf, unfinishedJoin} from "@/manager/joining-file"
import {dataLayout, findFolder, Layout, onOtherDisk, statsIfAny} from "@/manager/layout"
import {withLock} from "@/manager/lock"
import {requireMachineName, saveMachine} from "@/manager/machine-file"
import {findClashes, hasTooLongName} from "@/manager/paths"
import {samples} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {metadataOf, NOTHING_FOLLOWED} from "@/manager/skipped-files"
import {LibraryPath, SampleRecord, SkippedMetadata} from "@/manager/types"
import {cannotRead, findUnreadable} from "@/manager/unreadable"

export interface InitOptions {
    readonly machineName: string
    /** Go on although the disk cannot share blocks, so that everything takes twice its space. */
    readonly acceptDoubleSpace: boolean
    /** Told once what was skipped, as other programs left it, before anything is made. */
    readonly onSkipped?: (metadata: SkippedMetadata) => void
}

const FILES_AT_ONCE = 8

export async function exists({data}: Layout): Promise<boolean> {
    return await statsIfAny(lstat, data) !== null
}

function alreadyExists({data, folder}: Layout): ManagerError {
    return new ManagerError('ALREADY_EXISTS', `${folder} is a library already: ${data} exists`, [data])
}

/** Refuses where a join was begun and not finished: what that has fetched would be lost, and it could not go on. */
async function requireNoJoin(layout: Layout): Promise<void> {
    const left = await unfinishedJoin(layout)
    if (left !== null) {
        throw new ManagerError('ALREADY_EXISTS', aboutUnfinished(layout, left, 'Now a new library was to be made there'), [left.dir])
    }
}

/** The files to import, with the size and time they have before anything is copied. */
async function filesToImport(folder: string): Promise<Pick<FolderListing, 'files' | 'skipped'>> {
    const listing = await listFolder(folder, NOTHING_FOLLOWED)
    const {files, skipped} = listing
    requireNoneGone(listing.gone, folder)
    // One whose name is too long is ordinary audio, which the owner may not be able to rename at once. It is left out,
    // and status lists it.
    const unsupported = listing.unsupported.filter(name => !hasTooLongName(name))
    if (unsupported.length > 0) {
        throw new ManagerError('UNSUPPORTED_FILE', 'Links, special files and names that cannot be stored must be '
            + `removed or renamed first: ${unsupported.map(name => JSON.stringify(name)).join(', ')}`, unsupported)
    }
    const unreadable = [...listing.unreadable, ...await findUnreadable(folder, files.map(({name}) => name))]
    if (unreadable.length > 0) {
        throw cannotRead(unreadable, 'move it out of this folder')
    }
    const nowhere: SampleRecord['content'] = {hash: '', size: 0}
    const clashes = findClashes(files.map(file => ({id: '', path: file.path, content: nowhere, deleted: false})))
    if (clashes.length > 0) {
        throw new ManagerError('PATH_TAKEN', 'These names count as the same, because macOS treats them so: '
            + clashes.map(group => group.map(name => JSON.stringify(name)).join(' and ')).join('; '), clashes.flat())
    }
    return {files, skipped}
}

/** Everything git wrote: it does not flush its own settings. */
export async function flushTree(folder: string): Promise<void> {
    const entries = await readdir(folder, {withFileTypes: true})
    await mapLimited(entries, FILES_AT_ONCE, entry => {
        const name = path.join(folder, entry.name)
        return entry.isDirectory() ? flushTree(name) : flushPath(name)
    })
    await flushPath(folder)
}

/** Whether copies share their blocks on the disk of the folder that the data is made in. NO_BLOCK_SHARING if not, unless that is accepted. */
export async function probeDisk(folder: string, partial: string, acceptDoubleSpace: boolean,
    runner: CommandRunner, freeBytes?: FreeBytes): Promise<boolean> {
    const sharesBlocks = await probeBlockSharing(runner, partial, freeBytes)
    requireAccepted(folder, sharesBlocks, acceptDoubleSpace)
    return sharesBlocks
}

export function requireAccepted(folder: string, sharesBlocks: boolean, acceptDoubleSpace: boolean): void {
    if (!sharesBlocks && !acceptDoubleSpace) {
        throw new ManagerError('NO_BLOCK_SHARING', `The disk of ${folder} cannot share space between copies, so the `
            + 'library would take twice the space of its files. This has to be accepted explicitly', [folder])
    }
}

/** The lock for making a library, which cannot be in its data yet. */
export const makingLock = ({data}: Pick<Layout, 'data'>): string => `${data}.lock`

/** Refuses a sample folder whose data would be on another disk. */
export async function requireOneDisk({folder, data}: Layout): Promise<void> {
    if ((await stat(folder)).dev !== (await stat(path.dirname(data))).dev) {
        throw onOtherDisk(folder, data)
    }
}

/** Makes the whole data folder under another name. */
async function build(folder: string, partial: string, files: readonly DiskFile[], options: InitOptions,
    runner: CommandRunner, now: () => Date, freeBytes?: FreeBytes): Promise<void> {
    const at = dataLayout(partial)
    const sharesBlocks = await probeDisk(folder, partial, options.acceptDoubleSpace, runner, freeBytes)
    const machine = {
        version: 2, id: randomUUID(), name: options.machineName, sharesBlocks, archive: false,
    } as const
    await saveMachine(at.machine, machine)
    const journal = await createJournal(runner, at.journal, machine, now)
    let head = await journal.head()

    const entries = new Map<LibraryPath, FolderEntry>()
    if (files.length > 0) {
        const cloner = createCloner(runner, sharesBlocks)
        const store = createBlobStore({dir: at.store, staging: at.staging, cloner})
        const contents = await store.ingest(files.map(({name}) => path.join(folder, name)))
        const records = files.map((file, index): SampleRecord =>
            ({id: randomUUID(), path: file.path, content: contents[index], deleted: false}))
        records.forEach(({id, content: {hash}}, index) => {
            // As it looked before it was copied, so that a file changed since is looked at again.
            const {path: name, size, mtimeMs} = files[index]
            entries.set(name, {id, hash, size, mtimeMs})
        })
        head = await journal.commit(head,
            {version: 1, kind: 'init', machine: machine.id, summary: `Import ${samples(files.length)}`},
            {records, conflicts: new Map()})
    }
    await saveState(at.state, {applied: head, entries})
    await flushTree(at.journal)
    await flushPath(partial)
}

/**
 * Makes a library from an existing folder, which is only read. Everything is made under a temporary name
 * and appears at once, so an interrupted one can simply be run again.
 */
export async function makeLibrary(
    folder: string, options: InitOptions, runner: CommandRunner, now: () => Date, freeBytes?: FreeBytes): Promise<Layout> {
    requireMachineName(options.machineName)
    const layout = await findFolder(folder)
    const parent = path.dirname(layout.data)
    await requireOneDisk(layout)
    if (await exists(layout)) {
        throw alreadyExists(layout)
    }
    await requireNoJoin(layout)
    const {files, skipped} = await filesToImport(layout.folder)
    options.onSkipped?.(metadataOf(skipped))

    const lock = makingLock(layout)
    const partial = partialOf(layout)
    await withLock(lock, 'init', async () => {
        // The lock file may go only once the library exists. Otherwise someone could be waiting with the removed
        // file while another locks a new one, and both would build; here both find the library and stop.
        if (await exists(layout)) {
            await rm(lock, {force: true})
            throw alreadyExists(layout)
        }
        // Again, as one can have begun and stopped meanwhile.
        await requireNoJoin(layout)
        await removeCopies(runner, partial)
        await mkdir(partial)
        try {
            await build(layout.folder, partial, files, options, runner, now, freeBytes)
            await rename(partial, layout.data)
        } catch (e) {
            // The first error is the one to report; what stays is removed by the next attempt.
            await removeCopies(runner, partial).catch(() => undefined)
            throw e
        }
        await flushPath(parent)
        await rm(lock, {force: true})
    })
    return layout
}
