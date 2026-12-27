/** Moving audio to and from another machine. What counts is only what the receiving machine has checked and stored. */
import {mkdir} from "node:fs/promises"
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {FreeBytes} from "@/manager/file-cloner"
import {mapLimited} from "@/manager/files"
import {Layout} from "@/manager/layout"
import {CommandRunner} from "@/manager/process"
import {sizeText} from "@/manager/sizes"
import {Adoption, fetchedFrom, takeIn} from "@/manager/sync/adoption"
import type {PeerLink} from "@/manager/sync/peer-link"
import {IDLE_S, moveFiles} from "@/manager/sync/rsync"
import {SyncProgress} from "@/manager/sync/types"
import {Content} from "@/manager/types"

export interface TransferLimits {
    /** What is moved before the receiving machine checks and stores it, and the next batch begins. A larger file goes alone. */
    readonly files: number
    readonly bytes: number
    /** How many seconds may pass without anything moving. */
    readonly idleS: number
}

export interface TransferDeps {
    readonly runner: CommandRunner
    /** The store of this machine, its layout, and whether copies on its disk share their blocks. */
    readonly store: BlobStore
    readonly layout: Layout
    readonly sharesBlocks: boolean
    readonly freeBytes: FreeBytes
    /** Called after each batch. */
    readonly onProgress?: (step: SyncProgress) => void
    /** DEFAULT_LIMITS unless a test says otherwise. */
    readonly limits?: TransferLimits
}

const GIB = 1024 ** 3
export const DEFAULT_LIMITS: TransferLimits = {files: 1000, bytes: GIB, idleS: IDLE_S}
/** What stays free on the disk that receives. */
const KEPT_FREE = GIB
const FILES_AT_ONCE = 8

/** Batches in the given order, each within the limits unless it is one file that is larger. */
export function toBatches(
    contents: readonly Content[], {files, bytes}: Pick<TransferLimits, 'files' | 'bytes'>): readonly (readonly Content[])[] {
    const batches: Content[][] = []
    let size = 0
    for (const content of contents) {
        const last = batches[batches.length - 1]
        if (last === undefined || last.length >= files || size + content.size > bytes) {
            batches.push([content])
            size = content.size
        } else {
            last.push(content)
            size += content.size
        }
    }
    return batches
}

const bytesOf = (contents: readonly Content[]): number => contents.reduce((sum, {size}) => sum + size, 0)

/** The machine that receives. */
interface Receiver {
    readonly name: string
    readonly freeBytes: number
    readonly sharesBlocks: boolean
}

/** Refuses what would fill the disk. While a batch is taken in, there are two copies of it, which can share their blocks. */
function requireRoom({name, freeBytes, sharesBlocks}: Receiver, batches: readonly (readonly Content[])[]): void {
    const sizes = batches.map(bytesOf)
    const needed = sizes.reduce((sum, size) => sum + size, 0) + (sharesBlocks ? 0 : Math.max(0, ...sizes))
    if (freeBytes - needed < KEPT_FREE) {
        throw new ManagerError('NO_SPACE', `There is not enough space on the disk of ${name}: the audio to move there needs `
            + `${sizeText(needed)}, and ${sizeText(freeBytes)} are free, of which ${sizeText(KEPT_FREE)} have to stay free. No audio was `
            + 'moved')
    }
}

interface Way {
    readonly direction: SyncProgress['direction']
    /** The name of the other machine. */
    readonly machine: string
    move(batch: readonly Content[]): ReturnType<typeof moveFiles>
    /** Has the receiving machine check and store what has come. */
    adopt(expected: readonly Content[]): Promise<Adoption>
    /** Whether that can still be done when the other machine cannot be reached. */
    readonly adoptsHere: boolean
}

/** Moves the batches one after the other, adds to `held` what is confirmed, and returns the first thing that went wrong. */
async function moveAll(batches: readonly (readonly Content[])[], way: Way, held: Set<string>,
                       {onProgress}: TransferDeps): Promise<ManagerError | null> {
    const {direction, machine} = way
    const all = batches.flat()
    const [ofFiles, ofBytes] = [all.length, bytesOf(all)]
    let [files, bytes] = [0, 0]
    let problem: ManagerError | null = null
    for (const batch of batches) {
        const failure = await way.move(batch)
        problem = problem ?? failure?.error ?? null
        if (failure?.error.code === 'UNREACHABLE' && !way.adoptsHere) {
            break
        }
        try {
            // Whatever rsync said: some of it can have come.
            (await way.adopt(batch)).held.forEach(hash => held.add(hash))
        } catch (e) {
            if (e instanceof ManagerError) {
                // If the connection is gone, that is also why rsync failed, whatever it said.
                return e.code === 'UNREACHABLE' ? e : problem ?? e
            }
            throw e
        }
        const arrived = batch.filter(({hash}) => held.has(hash))
        files += arrived.length
        bytes += bytesOf(arrived)
        onProgress?.({machine, direction, files, ofFiles, bytes, ofBytes})
        if (failure && !failure.isThrough) {
            break
        }
    }
    return problem
}

function unique(contents: readonly Content[]): readonly Content[] {
    return [...new Map(contents.map(content => [content.hash, content])).values()]
}

/**
 * Sends contents that the other machine lacks. `confirmed` are those that its store holds, as it says after checking them,
 * and `unconfirmed` all the others: what our store lacks, what arrived damaged, and what it did not answer about, though it
 * may have that. `problem` is the first failure, if there was one; after it only what can still be done is done. Rejects
 * only if no audio was moved, with NO_SPACE if the disk there would keep less than 1 GiB.
 */
export async function sendAudio(link: PeerLink, contents: readonly Content[], deps: TransferDeps):
    Promise<{confirmed: readonly Content[]; unconfirmed: readonly Content[]; problem: ManagerError | null}> {
    const {store, layout, limits = DEFAULT_LIMITS} = deps
    const asked = unique(contents)
    const held = new Set<string>()
    let problem: ManagerError | null = null
    if (asked.length > 0) {
        // First what a transfer that broke off has left there. It is not sent again, and takes no space from this one.
        (await link.adopt(asked)).held.forEach(hash => held.add(hash))
        const rest = asked.filter(({hash}) => !held.has(hash))
        // Apple's rsync does not send what comes after a file that is missing, so none may be missing.
        const ours = await mapLimited(rest, FILES_AT_ONCE, content => store.holds(content))
        const batches = toBatches(rest.filter((_, index) => ours[index]), limits)
        if (batches.length > 0) {
            const {machine: {name}, freeBytes, sharesBlocks} = await link.hello()
            requireRoom({name, freeBytes, sharesBlocks}, batches)
            problem = await moveAll(batches, {
                direction: 'sending', machine: name, adoptsHere: false,
                move: batch => moveFiles({link, verb: 'rsync-in', folder: layout.store, contents: batch},
                    {runner: deps.runner, idleS: limits.idleS}),
                adopt: batch => link.adopt(batch),
            }, held, deps)
        }
    }
    return {
        confirmed: contents.filter(({hash}) => held.has(hash)), unconfirmed: contents.filter(({hash}) => !held.has(hash)), problem,
    }
}

/**
 * Fetches contents that this machine lacks. `fetched` are those that our store holds now, after checking them, and
 * `lacking` all the others: what the other machine lacks too, what arrived damaged, and what did not arrive. `problem`, and
 * when it rejects, are as with `sendAudio`; here the disk of this machine counts. An error of our own disk is passed on.
 */
export async function fetchAudio(link: PeerLink, contents: readonly Content[], deps: TransferDeps):
    Promise<{fetched: readonly Content[]; lacking: readonly Content[]; problem: ManagerError | null}> {
    const {store, layout, limits = DEFAULT_LIMITS} = deps
    const asked = unique(contents)
    const held = new Set<string>()
    let problem: ManagerError | null = null
    if (asked.length > 0) {
        const {machine: {id, name}} = await link.hello()
        const folder = fetchedFrom(layout, id)
        const adopt = (expected: readonly Content[]): Promise<Adoption> => takeIn(store, folder, expected)
        ;(await adopt(asked)).held.forEach(hash => held.add(hash))
        const rest = asked.filter(({hash}) => !held.has(hash))
        const theyLack = new Set((await link.lacking(rest)).map(({hash}) => hash))
        const batches = toBatches(rest.filter(({hash}) => !theyLack.has(hash)), limits)
        if (batches.length > 0) {
            requireRoom({name: 'this machine', freeBytes: await deps.freeBytes(layout.data), sharesBlocks: deps.sharesBlocks}, batches)
            problem = await moveAll(batches, {
                direction: 'fetching', machine: name, adoptsHere: true, adopt,
                async move(batch) {
                    await mkdir(folder, {recursive: true})
                    return moveFiles({link, verb: 'rsync-out', folder, contents: batch}, {runner: deps.runner, idleS: limits.idleS})
                },
            }, held, deps)
        }
    }
    return {fetched: contents.filter(({hash}) => held.has(hash)), lacking: contents.filter(({hash}) => !held.has(hash)), problem}
}
