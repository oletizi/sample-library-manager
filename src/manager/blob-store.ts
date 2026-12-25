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

    async function has(hash: ContentHash): Promise<boolean> {
        try {
            return (await stat(pathOf(hash))).isFile()
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                return false
            }
            throw e
        }
    }

    async function verify(hash: ContentHash): Promise<boolean> {
        return await has(hash) && (await hashFile(pathOf(hash))).hash === hash
    }

    /** Gives a staged copy its final name, unless that content is there already. */
    async function place(staged: string, hash: ContentHash): Promise<void> {
        if (await has(hash)) {
            return
        }
        const final = pathOf(hash)
        await chmod(staged, 0o444)
        // Before it gets the name: a file under a final name is always whole.
        await flushFile(staged)
        await mkdir(path.dirname(final), {recursive: true})
        try {
            await moveWithoutReplacing(staged, final)
        } catch (e) {
            // The same content was placed meanwhile.
            if (!(e instanceof ManagerError && e.code === 'PATH_TAKEN')) {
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
            // The copy is hashed, not the source, which may change at any time.
            const contents = await mapLimited(pairs, FILES_AT_ONCE, async ({to}) => {
                const content = await hashFile(to)
                await place(to, content.hash)
                return content
            })
            await flushNames(contents)
            return contents
        } finally {
            await rm(work, {recursive: true, force: true})
        }
    }

    return {has, pathOf, ingest, verify}
}
