import {createHash, randomUUID} from "node:crypto"
import {createReadStream} from "node:fs"
import {chmod, link, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, unlink} from "node:fs/promises"
import path from "node:path"
import {Arrived, FIRST_DIGITS, listArrived, removeArrived} from "@/manager/arrivals"
import {ManagerError} from "@/manager/errors"
import {FileCloner} from "@/manager/file-cloner"
import {errorCode, flushPath, mapLimited, moveWithoutReplacing} from "@/manager/files"
import {statsIfAny} from "@/manager/layout"
import {CONTENT_HASH} from "@/manager/record"
import {Content, ContentHash} from "@/manager/types"

export interface BlobStore {
    has(hash: ContentHash): Promise<boolean>

    /** Whether the content is there and has the right size. Does not read it. */
    holds(content: Content): Promise<boolean>

    /** The names of all that is there, without looking at any of it. */
    list(): Promise<ReadonlySet<ContentHash>>

    /** `<store>/<first 2 digits>/<hash>` */
    pathOf(hash: ContentHash): string

    /**
     * Stores the content of each file and returns it in the order of the sources. When it returns, all of
     * it is flushed and in place. The sources are left as they are. A damaged stored copy of one of the
     * contents is replaced by a good one and kept beside it as `<hash>.damaged-<uuid>`.
     */
    ingest(sources: readonly string[]): Promise<readonly Content[]>

    /**
     * Stores the content of each file whose copy has the hash that is given for it, and returns those hashes. The others are not
     * stored. All else is as with `ingest`.
     */
    ingestIfRight(files: readonly {readonly source: string; readonly hash: ContentHash}[]): Promise<readonly ContentHash[]>

    /**
     * Takes in what another machine has put into the folder as `<first 2 digits>/<hash>`: every file whose content matches
     * its name, durably. `refused` has the names of the others. Then removes the folder with all that is in it. It is not
     * trusted: a link is not followed, and other names are not looked at.
     *
     * First of all the folder gets another name beside its own, so that what is delivered from then on goes to a new one
     * and stays. Only what an rsync still writes that was started before that can be lost, and has to be sent again. If this
     * fails or is killed, the next call for the same folder goes on with it. It needs no lock and uses no staging: of two calls
     * at once neither fails because of the other, but then each tells only of what it has taken in itself.
     */
    adopt(folder: string): Promise<Adopted>

    /** Those of the contents that are stored: read just now, matching their names, and durable. */
    confirm(hashes: readonly ContentHash[], onRead?: () => void): Promise<readonly ContentHash[]>

    /** False if the content is missing or damaged. */
    verify(hash: ContentHash): Promise<boolean>

    /** Reads the stored copy. It is damaged if it does not match its name or cannot be read. */
    condition(hash: ContentHash): Promise<ContentCondition>

    /**
     * Removes the one stored file of a content, sound or damaged, and nothing beside it. When it returns, that is on the disk. One that
     * is gone already is no error. BAD_RECORD for what is no content hash, or no file of the store itself, such as a link.
     *
     * Only `letGo` in holding/leaving.ts may call this, as it alone knows that nothing here needs the audio and that an archive has it.
     */
    drop(hash: ContentHash): Promise<void>
}

export type ContentCondition = 'sound' | 'missing' | 'damaged'

/** A copy of our own of a content, which has no final name yet. */
interface Staged {
    readonly staged: string
    readonly hash: ContentHash
}

export interface Adopted {
    readonly adopted: readonly Content[]
    readonly refused: readonly string[]
}

const FILES_AT_ONCE = 8
/**
 * How many files are copied, read, flushed one right after another, and then named, before the next are begun. A folder with all the
 * copies of a large library would take far longer to work in, on a spinning disk.
 */
const FILES_PER_ROUND = 1000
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
    /** By folder. A flush takes far longer than what is flushed. */
    const [nextFlush, runningFlush] = [new Map<string, Promise<void>>(), new Map<string, Promise<void>>()]

    function pathOf(hash: ContentHash): string {
        if (!CONTENT_HASH.test(hash)) {
            throw new ManagerError('BAD_RECORD', `Not a content hash: ${JSON.stringify(hash)}`, [hash])
        }
        return path.join(dir, hash.slice(0, 2), hash)
    }

    async function sizeOf(hash: ContentHash): Promise<number | null> {
        try {
            const found = await stat(pathOf(hash))
            return found.isFile() ? found.size : null
        } catch (e) {
            // Also if something that is not ours is where the folder of the file would be.
            if (errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR') {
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

    async function list(): Promise<ReadonlySet<ContentHash>> {
        const folders = await statsIfAny(stat, dir) === null ? [] : await readdir(dir)
        // Other programs leave things of their own here, such as the .DS_Store of the Finder.
        const names = await mapLimited(folders.filter(name => FIRST_DIGITS.test(name)), FILES_AT_ONCE, async folder => {
            const within = path.join(dir, folder)
            if (!(await statsIfAny(stat, within))?.isDirectory()) {
                return []
            }
            return (await readdir(within, {withFileTypes: true}))
                .filter(entry => CONTENT_HASH.test(entry.name) && entry.name.startsWith(folder) && entry.isFile())
                .map(entry => entry.name)
        })
        return new Set(names.flat())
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

    /** Gives a staged copy, which is on the disk, its final name. A damaged file that has the name gets a second one, so that it is kept. */
    async function name({staged, hash, found}: Staged & {found: ContentCondition}): Promise<void> {
        const final = pathOf(hash)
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
     * Gives staged copies of different contents their final names. A sound file that has the name already is left, and the staged copy
     * dropped. All are flushed before any gets its name, since a file under a final name is always whole. They are flushed one right after
     * another: a flush writes out every change to the disk until then, so after other work each would take as long as the first.
     */
    async function place(copies: readonly Staged[]): Promise<void> {
        const found = await mapLimited(copies, FILES_AT_ONCE, async copy => ({...copy, found: await condition(copy.hash)}))
        const wanted = found.filter(copy => copy.found !== 'sound')
        await mapLimited(wanted, FILES_AT_ONCE, ({staged}) => chmod(staged, 0o444))
        await mapLimited(wanted, FILES_AT_ONCE, ({staged}) => flushPath(staged))
        await mapLimited(wanted, FILES_AT_ONCE, name)
    }

    /**
     * Makes the names durable, those found already there too: whoever placed them may not have flushed yet.
     */
    async function flushNames(hashes: readonly ContentHash[]): Promise<void> {
        if (hashes.length === 0) {
            return
        }
        const folders = new Set(hashes.map(hash => path.dirname(pathOf(hash))))
        await mapLimited([...folders], FILES_AT_ONCE, flushPath)
        await flushPath(dir)
        await flushPath(path.dirname(dir))
    }

    /**
     * Copies the files to a new folder whose path begins with `prefix`, reads the copies, and stores those that are wanted, some at a
     * time. Returns the contents of all. If it fails, some can have been stored.
     */
    async function take(sources: readonly string[], prefix: string,
                        isWanted: (content: Content, index: number) => boolean): Promise<readonly Content[]> {
        const work = await mkdtemp(prefix)
        try {
            // So that each content is placed or checked once, however many sources hold it.
            const placed = new Set<ContentHash>()
            const contents: Content[] = []
            for (let first = 0; first < sources.length; first += FILES_PER_ROUND) {
                const copies = path.join(work, `copies-${first}`)
                const pairs = sources.slice(first, first + FILES_PER_ROUND)
                    .map((from, offset) => ({from, to: path.join(copies, `${offset}`), index: first + offset}))
                await cloner.clone(pairs, path.join(work, 'cloning'))
                // The copies are hashed, not the sources, which may change at any time.
                const read = await mapLimited(pairs, FILES_AT_ONCE,
                    async ({to, index}) => ({staged: to, index, content: await hashFile(to)}))
                const fresh: Staged[] = []
                for (const {staged, index, content} of read) {
                    contents.push(content)
                    if (isWanted(content, index) && !placed.has(content.hash)) {
                        placed.add(content.hash)
                        fresh.push({staged, hash: content.hash})
                    }
                }
                await place(fresh)
                // Copies of what is stored already.
                await rm(copies, {recursive: true, force: true})
            }
            await flushNames(contents.filter(isWanted).map(({hash}) => hash))
            return contents
        } finally {
            await rm(work, {recursive: true, force: true})
        }
    }

    async function ingestWanted(sources: readonly string[],
                                isWanted: (content: Content, index: number) => boolean): Promise<readonly Content[]> {
        if (sources.length === 0) {
            return []
        }
        await mkdir(staging, {recursive: true})
        return take(sources, path.join(path.resolve(staging), 'ingest-'), isWanted)
    }

    const ingest = (sources: readonly string[]): Promise<readonly Content[]> => ingestWanted(sources, () => true)

    async function ingestIfRight(files: readonly {source: string; hash: ContentHash}[]): Promise<readonly ContentHash[]> {
        const isRight = ({hash}: Content, index: number): boolean => hash === files[index].hash
        const contents = await ingestWanted(files.map(({source}) => source), isRight)
        return contents.filter(isRight).map(({hash}) => hash)
    }

    /** What lies beside the folder under its name with this added. */
    async function beside(folder: string, added: string): Promise<readonly string[]> {
        const parent = path.dirname(folder)
        const names = await readdir(parent).catch(e => {
            if (errorCode(e) === 'ENOENT') {
                return []
            }
            throw e
        })
        return names.filter(name => name.startsWith(`${path.basename(folder)}${added}`)).map(name => path.join(parent, name))
    }

    /** Gives a file or folder another name; false if it is not there. */
    async function renamed(from: string, to: string): Promise<boolean> {
        try {
            await rename(from, to)
            return true
        } catch (e) {
            if (errorCode(e) === 'ENOENT') {
                return false
            }
            throw e
        }
    }

    /**
     * Lists such a folder, again if parts of it vanish meanwhile. Each time that means that another adoption has finished with it,
     * so this ends, however many there are.
     */
    async function listSetAside(folder: string): Promise<Arrived> {
        for (;;) {
            try {
                return await listArrived(folder)
            } catch (e) {
                if (errorCode(e) !== 'ENOENT') {
                    throw e
                }
            }
        }
    }

    /** Takes in one folder that no rsync is given any more, and calls it `finished` once all that is sound in it is stored. */
    async function adoptSetAside(folder: string, finished: string): Promise<Adopted> {
        const {files, others} = await listSetAside(folder)
        if (files.length === 0) {
            await renamed(folder, finished)
            return {adopted: [], refused: others}
        }
        const inFolder = files.map(hash => path.join(folder, hash.slice(0, 2), hash))
        try {
            const isRight = ({hash}: Content, index: number): boolean => hash === files[index]
            // Copied before they are read: whoever sent them could still be writing.
            const contents = await take(inFolder, path.join(folder, 'copies-'), isRight)
            await renamed(folder, finished)
            return {adopted: contents.filter(isRight), refused: [...others, ...files.filter((_, index) => !isRight(contents[index], index))]}
        } catch (e) {
            // Another adoption has worked on it too, and was first: it gets its last name only when everything is stored. Until
            // then its files are there.
            if (await statsIfAny(lstat, inFolder[0]) === null) {
                // Copying may have made the folder anew. If it is not empty, a third one is at work there and removes it.
                await rmdir(folder).catch(error => {
                    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) {
                        throw error
                    }
                })
                return {adopted: [], refused: []}
            }
            throw e
        }
    }

    async function adopt(folder: string): Promise<Adopted> {
        const from = path.resolve(folder)
        const [working, finished] = ['.adopting-', '.adopted-']
        await renamed(from, `${from}${working}${randomUUID()}`)
        const sweep = async (): Promise<void> => {
            for (const each of await beside(from, finished)) {
                await removeArrived(each)
            }
        }
        await sweep()
        const adopted: Content[] = []
        const refused: string[] = []
        // Also those of adoptions that were killed or failed. One that is still at work cannot be told from them.
        for (const each of await beside(from, working)) {
            const found = await adoptSetAside(each, `${from}${finished}${randomUUID()}`)
            adopted.push(...found.adopted)
            refused.push(...found.refused)
            await sweep()
        }
        return {adopted, refused}
    }

    async function confirm(hashes: readonly ContentHash[], onRead: () => void = () => undefined): Promise<readonly ContentHash[]> {
        const sound = await mapLimited(hashes, FILES_AT_ONCE, async hash => {
            const isSound = await verify(hash)
            onRead()
            return isSound
        })
        const confirmed = hashes.filter((_, index) => sound[index])
        await flushNames(confirmed)
        return confirmed
    }

    async function drop(hash: ContentHash): Promise<void> {
        const file = pathOf(hash)
        const folder = path.dirname(file)
        const [around, found] = [await statsIfAny(lstat, folder), await statsIfAny(lstat, file)]
        if (around === null) {
            return
        }
        if (!around.isDirectory() || (found !== null && !found.isFile())) {
            throw new ManagerError('BAD_RECORD', `This is no file of the store, but a link or a folder, or is reached through a link, so it was `
                + `not removed: ${file}`, [file])
        }
        if (found !== null) {
            await unlink(file)
        }
        // Also if it was gone: whoever removed it may not have come to this.
        await flushSoon(folder)
    }

    /** Flushes a folder from now on: with the next flush that begins, which others that alter it at the same time wait for too. */
    function flushSoon(folder: string): Promise<void> {
        const waiting = nextFlush.get(folder)
        if (waiting) {
            return waiting
        }
        const flush = (runningFlush.get(folder) ?? Promise.resolve()).catch(() => undefined).then(() => {
            // Who comes from here on may be too late for this one.
            nextFlush.delete(folder)
            const running = flushPath(folder).finally(() => runningFlush.get(folder) === running && runningFlush.delete(folder))
            runningFlush.set(folder, running)
            return running
        })
        nextFlush.set(folder, flush)
        return flush
    }

    return {has, holds, list, pathOf, ingest, ingestIfRight, adopt, confirm, verify, condition, drop}
}
