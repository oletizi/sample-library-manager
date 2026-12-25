import {createHash, randomUUID} from "node:crypto"
import {createReadStream} from "node:fs"
import {chmod, link, mkdir, mkdtemp, rename, rm, stat} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {FileCloner} from "@/manager/file-cloner"
import {errorCode, flushFile, flushFolder, mapLimited, moveWithoutReplacing} from "@/manager/files"
import {Content, ContentHash} from "@/manager/types"

export interface BlobStore {
    has(hash: ContentHash): Promise<boolean>

    /** Whether the content is there and has the right size. Does not read it. */
    holds(content: Content): Promise<boolean>

    /** `<store>/<first 2 digits>/<hash>` */
    pathOf(hash: ContentHash): string

    /**
     * Stores the content of each file and returns it in the order of the sources. When it returns, all of
     * it is flushed and in place. The sources are left as they are. A damaged stored copy of one of the
     * contents is replaced by a good one and kept beside it as `<hash>.damaged-<uuid>`.
     */
    ingest(sources: readonly string[]): Promise<readonly Content[]>

    /** False if the content is missing or damaged. */
    verify(hash: ContentHash): Promise<boolean>

    /** Reads the stored copy. It is damaged if it does not match its name or cannot be read. */
    condition(hash: ContentHash): Promise<ContentCondition>
}

export type ContentCondition = 'sound' | 'missing' | 'damaged'


const HASH = /^[0-9a-f]{64}$/
const FILES_AT_ONCE = 8
/** The errors that say this file cannot be read, rather than that something is wrong with the process. */
const UNREADABLE = ['EIO', 'EACCES', 'EPERM', 'ENXIO', 'EBADMSG', 'EUCLEAN']

export function isUnreadable(error: unknown): boolean {
    return UNREADABLE.includes(errorCode(error) ?? '')
}

export async function hashFile(file: string): Promise<Content> {
    const digest = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(file, {highWaterMark: 1024 * 1024})) {
        if (!Buffer.isBuffer(chunk)) {
            throw new TypeError(`Reading ${file} did not give bytes`)
        }
        digest.update(chunk)
        size += chunk.length
    }
    return {hash: digest.digest('hex'), size}
}

export function createBlobStore(deps: {dir: string; staging: string; cloner: FileCloner}): BlobStore {
    const {staging, cloner} = deps
    const dir = path.resolve(deps.dir)

    function pathOf(hash: ContentHash): string {
        if (!HASH.test(hash)) {
            throw new ManagerError('BAD_RECORD', `Not a content hash: ${JSON.stringify(hash)}`, [hash])
        }
        return path.join(dir, hash.slice(0, 2), hash)
    }

    async function sizeOf(hash: ContentHash): Promise<number | null> {
        try {
            const found = await stat(pathOf(hash))
            return found.isFile() ? found.size : null
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                return null
            }
            throw e
        }
    }

    async function has(hash: ContentHash): Promise<boolean> {
        return await sizeOf(hash) !== null
    }

    async function holds({hash, size}: Content): Promise<boolean> {
        return await sizeOf(hash) === size
    }

    async function condition(hash: ContentHash): Promise<ContentCondition> {
        try {
            if (!await has(hash)) {
                return 'missing'
            }
            return (await hashFile(pathOf(hash))).hash === hash ? 'sound' : 'damaged'
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                return 'missing'
            }
            if (isUnreadable(e)) {
                return 'damaged'
            }
            throw e
        }
    }

    async function verify(hash: ContentHash): Promise<boolean> {
        return await condition(hash) === 'sound'
    }

    /**
     * Gives a staged copy its final name. A sound file that has the name already is left, and the staged copy
     * dropped. A damaged one gets a second name, so that it is kept, and the staged copy takes its place.
     */
    async function place(staged: string, hash: ContentHash): Promise<void> {
        const found = await condition(hash)
        if (found === 'sound') {
            return
        }
        const final = pathOf(hash)
        await chmod(staged, 0o444)
        // Before it gets the name: a file under a final name is always whole.
        await flushFile(staged)
        await mkdir(path.dirname(final), {recursive: true})
        if (found === 'damaged') {
            await link(final, `${final}.damaged-${randomUUID()}`)
            // At once, so that the name is never without a file.
            await rename(staged, final)
            return
        }
        try {
            await moveWithoutReplacing(staged, final)
        } catch (e) {
            // Another call may have placed this name meanwhile.
            if (!(e instanceof ManagerError && e.code === 'PATH_TAKEN' && await verify(hash))) {
                throw e
            }
        }
    }

    /**
     * Makes the names durable, those found already there too: whoever placed them may not have flushed yet.
     */
    async function flushNames(contents: readonly Content[]): Promise<void> {
        const folders = new Set(contents.map(content => path.dirname(pathOf(content.hash))))
        await mapLimited([...folders], FILES_AT_ONCE, flushFolder)
        await flushFolder(dir)
        await flushFolder(path.dirname(dir))
    }

    async function ingest(sources: readonly string[]): Promise<readonly Content[]> {
        if (sources.length === 0) {
            return []
        }
        await mkdir(staging, {recursive: true})
        const work = await mkdtemp(path.join(path.resolve(staging), 'ingest-'))
        try {
            const pairs = sources.map((from, index) => ({from, to: path.join(work, 'copies', `${index}`)}))
            await cloner.clone(pairs, path.join(work, 'cloning'))
            // So that each content is placed or checked once, however many sources hold it.
            const placed = new Map<ContentHash, Promise<void>>()
            // The copy is hashed, not the source, which may change at any time.
            const contents = await mapLimited(pairs, FILES_AT_ONCE, async ({to}) => {
                const content = await hashFile(to)
                const placing = placed.get(content.hash) ?? place(to, content.hash)
                placed.set(content.hash, placing)
                await placing
                return content
            })
            await flushNames(contents)
            return contents
        } finally {
            await rm(work, {recursive: true, force: true})
        }
    }

    return {has, holds, pathOf, ingest, verify, condition}
}
