import {randomUUID} from "node:crypto"
import {lstat, mkdir, readdir, rename, rm, stat} from "node:fs/promises"
import path from "node:path"
import {createBlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {createCloner, FreeBytes, probeBlockSharing, removeCopies} from "@/manager/file-cloner"
import {flushPath, mapLimited} from "@/manager/files"
import {DiskFile, listFolder} from "@/manager/folder-scanner"
import {FolderEntry, saveState} from "@/manager/folder-state"
import {createJournal} from "@/manager/journal/git-journal"
import {dataLayout, findFolder, Layout, onOtherDisk, statsIfAny} from "@/manager/layout"
import {withLock} from "@/manager/lock"
import {requireMachineName, saveMachine} from "@/manager/machine-file"
import {findClashes, hasTooLongName} from "@/manager/paths"
import {samples} from "@/manager/planner"
import {CommandRunner} from "@/manager/process"
import {LibraryPath, SampleRecord} from "@/manager/types"
import {cannotRead, findUnreadable} from "@/manager/unreadable"

export interface InitOptions {
    readonly machineName: string
    /** Go on although the disk cannot share blocks, so that everything takes twice its space. */
    readonly acceptDoubleSpace: boolean
}

const FILES_AT_ONCE = 8

async function exists({data}: Layout): Promise<boolean> {
    return await statsIfAny(lstat, data) !== null
}

function alreadyExists({data, folder}: Layout): ManagerError {
    return new ManagerError('ALREADY_EXISTS', `${folder} is a library already: ${data} exists`, [data])
}

/** The files to import, with the size and time they have before anything is copied. */
async function filesToImport(folder: string): Promise<readonly DiskFile[]> {
    const listing = await listFolder(folder)
    const {files} = listing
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
    return files
}

/** Everything git wrote: it does not flush its own settings. */
async function flushTree(folder: string): Promise<void> {
    const entries = await readdir(folder, {withFileTypes: true})
    await mapLimited(entries, FILES_AT_ONCE, entry => {
        const name = path.join(folder, entry.name)
        return entry.isDirectory() ? flushTree(name) : flushPath(name)
    })
    await flushPath(folder)
}

/** Makes the whole data folder under another name. */
async function build(folder: string, partial: string, files: readonly DiskFile[], options: InitOptions,
    runner: CommandRunner, now: () => Date, freeBytes?: FreeBytes): Promise<void> {
    const at = dataLayout(partial)
    const sharesBlocks = await probeBlockSharing(runner, partial, freeBytes)
    if (!sharesBlocks && !options.acceptDoubleSpace) {
        throw new ManagerError('NO_BLOCK_SHARING', `The disk of ${folder} cannot share space between copies, so the `
            + 'library would take twice the space of its files. This has to be accepted explicitly', [folder])
    }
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
    if ((await stat(layout.folder)).dev !== (await stat(parent)).dev) {
        throw onOtherDisk(layout.folder, layout.data)
    }
    if (await exists(layout)) {
        throw alreadyExists(layout)
    }
    const files = await filesToImport(layout.folder)

    const lock = `${layout.data}.lock`
    const partial = `${layout.data}.partial`
    await withLock(lock, 'init', async () => {
        // The lock file may go only once the library exists. Otherwise someone could be waiting with the removed
        // file while another locks a new one, and both would build; here both find the library and stop.
        if (await exists(layout)) {
            await rm(lock, {force: true})
            throw alreadyExists(layout)
        }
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
