/**
 * Taking audio from an older copy of the samples on this machine, so that it need not be sent. That folder is only read, and
 * nothing in it is trusted: what a file holds is told by the hash of the copy that was made of it, never by its name or date.
 */
import {lstat, readdir, realpath, stat} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {sweepStaging} from "@/manager/file-cloner"
import {deviceOf, errorCode, identity, mapLimited} from "@/manager/files"
import {listFolder} from "@/manager/folder-scanner"
import {partialOf} from "@/manager/joining-file"
import {Layout, statsIfAny} from "@/manager/layout"
import {lineage} from "@/manager/plan-input"
import {NOTHING_FOLLOWED} from "@/manager/skipped-files"
import {DEFAULT_LIMITS, requireRoom, toBatches, TransferDeps, TransferLimits} from "@/manager/sync/audio-transfer"
import {storedOf} from "@/manager/sync/contents"
import type {StillToPlace} from "@/manager/sync/placing"
import {Content, ContentHash} from "@/manager/types"
import {asUnreadable, findUnreadable, hashIfReadable} from "@/manager/unreadable"

export interface TakenAudio {
    /** How many contents were taken, and their size. */
    readonly files: number
    readonly bytes: number
    /** Files and folders in the older copy that cannot be read, so that nobody knows whether they hold audio that is needed. */
    readonly unreadable: readonly string[]
}

/** The files in the older copy that can be of use, all of which have to be read. */
export interface Reading {
    readonly files: number
    readonly bytes: number
}

const FILES_AT_ONCE = 8

/** Refuses an older copy that cannot be read, or that overlaps with the new folder. Returns its real path. Writes nothing. */
export async function requireOldFolder(from: string, layout: Layout): Promise<string> {
    if (!(await statsIfAny(stat, from))?.isDirectory()) {
        throw new ManagerError('FOLDER_UNAVAILABLE', `There is no folder ${from}, which was given with --audio-from. If it is on another `
            + 'disk, connect that first', [from])
    }
    const folder = await realpath(from)
    try {
        await readdir(folder)
    } catch (e) {
        if (asUnreadable(e, '', 'folder') === null) {
            throw e
        }
        throw new ManagerError('UNREADABLE_FILE', `The folder ${from}, which was given with --audio-from, cannot be read. Make it `
            + 'readable, or leave --audio-from out: then all audio is fetched', [from])
    }
    const found = await Promise.all([layout.folder, layout.data, partialOf(layout)].map(name => statsIfAny(lstat, name)))
    const ours = found.flatMap(stats => stats === null ? [] : [identity(stats)])
    const above = await lineage(folder)
    const around = await lineage(path.dirname(layout.folder))
    if (ours.some(each => above.has(each)) || around.has(identity(await lstat(folder)))) {
        throw new ManagerError('BAD_PATH', `The new folder ${layout.folder} and ${from}, which was given with --audio-from, are the same, or `
            + 'one is inside the other. Choose a new folder outside the older copy', [layout.folder, from])
    }
    return folder
}

/** The hash of a file, null if it cannot be read, or '' if it is gone. */
async function look(file: string): Promise<ContentHash | null> {
    try {
        return await hashIfReadable(file)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return ''
        }
        throw e
    }
}

interface Found extends Content {
    /** Its name in the older copy. */
    readonly name: string
}

/** A file on this machine whose content is to be stored. */
export interface ToTake extends Content {
    readonly source: string
}

/** NO_SPACE if the disk would keep less than 1 GiB once these are stored and placed. A copy that shares its blocks takes none. */
export async function requireRoomToTake(files: readonly ToTake[], {layout, sharesBlocks, freeBytes}: Pick<TransferDeps, 'layout' | 'sharesBlocks' | 'freeBytes'>,
                                        stillToPlace: StillToPlace, limits: Pick<TransferLimits, 'files' | 'bytes'>): Promise<void> {
    const here = await deviceOf(layout.data)
    const devices = await mapLimited(files, FILES_AT_ONCE, async ({source}) => (await statsIfAny(stat, source))?.dev)
    const costly = files.filter((_, index) => !sharesBlocks || devices[index] !== here)
    await requireRoom({name: 'this machine', freeBytes: await freeBytes(layout.data), sharesBlocks}, toBatches(costly, limits), stillToPlace, files)
}

/**
 * Stores those of the contents that this machine lacks and the older copy has. Links in that are not followed. A file that cannot
 * be read is passed over and told of. NO_SPACE, before anything is copied, if the disk would keep less than 1 GiB. Needs the
 * library's lock, as it uses its staging folder.
 */
export async function takeOldAudio(folder: string, contents: readonly Content[], deps: TransferDeps,
                                   onReading: (files: Reading) => void = () => undefined): Promise<TakenAudio> {
    const {layout, store, runner, stillToPlace, limits = DEFAULT_LIMITS} = deps
    // What a join that was killed has left there takes space too.
    await sweepStaging(runner, layout.staging)
    const {lacking} = await storedOf(store, contents)
    const listing = await listFolder(folder, NOTHING_FOLLOWED)
    const closed = await findUnreadable(folder, listing.files.map(({name}) => name))
    const unreadable = new Set([...listing.unreadable, ...closed].map(each => each.path))

    // A file of another size cannot be any of them. Whether one of the right size is, only its content tells.
    const sizes = new Set(lacking.map(({size}) => size))
    const candidates = listing.files.filter(file => sizes.has(file.size) && !unreadable.has(file.path))
    if (candidates.length > 0) {
        onReading({files: candidates.length, bytes: candidates.reduce((sum, {size}) => sum + size, 0)})
    }
    const nameOf = new Map<ContentHash, string>()
    await mapLimited(candidates, FILES_AT_ONCE, async ({name, path: shown}) => {
        const hash = await look(path.join(folder, name))
        if (hash === null) {
            unreadable.add(shown)
        } else if (!nameOf.has(hash)) {
            nameOf.set(hash, name)
        }
    })
    const found = lacking.flatMap((content): Found[] => {
        const name = nameOf.get(content.hash)
        return name === undefined ? [] : [{...content, name}]
    })

    if (found.length > 0) {
        await requireRoomToTake(found.map(({name, ...content}) => ({...content, source: path.join(folder, name)})), deps, stillToPlace, limits)
    }

    /** Gives those that were stored. Copying many at once fails for one of them, so then each is copied alone. */
    async function take(batch: readonly Found[]): Promise<readonly Found[]> {
        try {
            const stored = new Set(await store.ingestIfRight(batch.map(({name, hash}) => ({source: path.join(folder, name), hash}))))
            return batch.filter(({hash}) => stored.has(hash))
        } catch (e) {
            if (batch.length > 1) {
                return (await mapLimited(batch, 1, each => take([each]))).flat()
            }
            const [{name}] = batch
            const now = await look(path.join(folder, name))
            if (now === null) {
                unreadable.add(name.normalize('NFC'))
            }
            // If the file is there and can be read, something is wrong with this machine.
            if (now === null || now === '') {
                return []
            }
            throw e
        }
    }

    const taken: Found[] = []
    for (const batch of toBatches(found, limits)) {
        taken.push(...await take(batch))
    }
    return {files: taken.length, bytes: taken.reduce((sum, {size}) => sum + size, 0), unreadable: [...unreadable].sort()}
}
