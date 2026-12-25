import {createHash} from "node:crypto"
import {createReadStream} from "node:fs"
import {chmod, mkdir, mkdtemp, rm, stat} from "node:fs/promises"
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
     * it is flushed and in place. The sources are left as they are.
     */
    ingest(sources: readonly string[]): Promise<readonly Content[]>

    /** False if the content is missing or no longer matches its name. */
    verify(hash: ContentHash): Promise<boolean>
}

const HASH = /^[0-9a-f]{64}$/
const FILES_AT_ONCE = 8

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

    async function verify(hash: ContentHash): Promise<boolean> {
        return await has(hash) && (await hashFile(pathOf(hash))).hash === hash
    }

    /** Throws if what is stored under this hash is not that content. */
    async function checkStored(hash: ContentHash): Promise<void> {
        if ((await hashFile(pathOf(hash))).hash !== hash) {
            throw new ManagerError('MISSING_CONTENT',
                `The stored copy of ${hash} is damaged: ${pathOf(hash)} no longer matches its name`, [hash])
        }
    }

    /**
     * Gives a staged copy its final name. If that name is taken, the file there is checked and the staged
     * copy is left to be dropped; a damaged one is neither replaced nor repaired.
     */
    async function place(staged: string, hash: ContentHash): Promise<void> {
        if (await has(hash)) {
            return checkStored(hash)
        }
        const final = pathOf(hash)
        await chmod(staged, 0o444)
        // Before it gets the name: a file under a final name is always whole.
        await flushFile(staged)
        await mkdir(path.dirname(final), {recursive: true})
        try {
            await moveWithoutReplacing(staged, final)
        } catch (e) {
            if (!(e instanceof ManagerError && e.code === 'PATH_TAKEN')) {
                throw e
            }
            // Another call placed this name meanwhile.
            await checkStored(hash)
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

    return {has, holds, pathOf, ingest, verify}
}
