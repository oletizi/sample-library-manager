/** When what is stored is made durable: before it gets its name, and in one go, as a flush writes out all that was changed until then. */
import {createHash} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {createCloner} from "@/manager/file-cloner"
import {runner} from "./library-lab"

/** What happened to files, in order. The two calls that change a name give the file's first and its last. */
const events: {readonly what: 'flushed' | 'mode' | 'named'; readonly file: string; readonly to?: string}[] = []
jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const naming = (call: (from: string, to: string) => Promise<void>) => async (from: string, to: string) => {
        events.push({what: 'named', file: from, to})
        await call(from, to)
    }
    return {
        ...actual,
        open: async (file: string, ...others: readonly string[]) => {
            const handle = await actual.open(file, ...others)
            const sync = handle.sync.bind(handle)
            handle.sync = async () => {
                await sync()
                events.push({what: 'flushed', file})
            }
            return handle
        },
        chmod: async (file: string, mode: number) => {
            await actual.chmod(file, mode)
            events.push({what: 'mode', file})
        },
        link: naming(actual.link),
        rename: naming(actual.rename),
    }
})

let root: string
let dir: string
let store: BlobStore

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'store-')))
    dir = path.join(root, 'store')
    store = createBlobStore({dir, staging: path.join(root, 'staging'), cloner: createCloner(runner, false)})
    events.length = 0
})
afterEach(() => fs.rmSync(root, {recursive: true, force: true}))

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex')

function write(texts: readonly string[]): readonly string[] {
    fs.mkdirSync(path.join(root, 'from'))
    return texts.map((text, index) => {
        const file = path.join(root, 'from', `${index}.wav`)
        fs.writeFileSync(file, text)
        return file
    })
}

/** The steps by which copies got names in the store, with where each is among all that happened. */
const namings = () => events.map((event, at) => ({...event, at})).filter(({what, to}) => what === 'named' && to !== undefined
    && path.dirname(path.dirname(to)) === dir && !to.includes('.damaged-'))

const at = (what: 'flushed' | 'mode', file: string): number => events.findIndex(event => event.what === what && event.file === file)

it('every file is on the disk, with its mode, before any of them gets its name, and nothing comes between those flushes', async () => {
    const texts = Array.from({length: 30}, (_, index) => `sample ${index}`)
    await store.ingest(write(texts))
    const named = namings()
    expect(named.map(({to}) => to).sort()).toEqual(texts.map(text => store.pathOf(hashOf(text))).sort())
    const flushes = named.map(({file}) => at('flushed', file)).sort((a, b) => a - b)
    expect(flushes[0]).toBeGreaterThan(Math.max(...named.map(({file}) => at('mode', file))))
    expect(flushes[0]).toBeGreaterThan(-1)
    expect(Math.max(...flushes)).toBeLessThan(Math.min(...named.map(({at: when}) => when)))
    expect(flushes).toEqual(flushes.map((_, index) => flushes[0] + index))
})

it('a damaged file is replaced only by a copy that is on the disk', async () => {
    const sources = write(['kick', 'snare'])
    await store.ingest(sources)
    const stored = store.pathOf(hashOf('kick'))
    fs.chmodSync(stored, 0o644)
    fs.writeFileSync(stored, '#ick')
    events.length = 0
    await store.ingest(sources)
    const named = namings()
    expect(named.map(({to}) => to)).toEqual([stored])
    expect(at('flushed', named[0].file)).toBeGreaterThan(-1)
    expect(at('flushed', named[0].file)).toBeLessThan(named[0].at)
    expect(await store.verify(hashOf('kick'))).toBe(true)
})

it('of more files than are flushed in one go, each is stored once, on the disk before it gets its name, and told of in order', async () => {
    const texts = Array.from({length: 2100}, (_, index) => `sample ${index % 1500}`)
    const contents = await store.ingest(write(texts))
    expect(contents.map(({hash}) => hash)).toEqual(texts.map(hashOf))
    const named = namings()
    expect(named.length).toBe(1500)
    const flushed = new Map(events.flatMap(({what, file}, when) => what === 'flushed' ? [[file, when] as const] : []))
    expect(named.filter(({file, at: when}) => !((flushed.get(file) ?? Infinity) < when))).toEqual([])
    expect((await store.list()).size).toBe(1500)
})

it('no folder ever has more than 250 copies, and no more than 1,000 wait at a time', async () => {
    const plain = createCloner(runner, false)
    const staging = path.join(root, 'staging')
    const waiting: number[] = []
    const inFolder: number[] = []
    const counting = createBlobStore({
        dir, staging, cloner: {
            ...plain,
            clone: async (pairs, work) => {
                await plain.clone(pairs, work)
                const files = fs.readdirSync(staging, {recursive: true, withFileTypes: true}).filter(entry => entry.isFile())
                const folders = files.map(({parentPath}) => parentPath)
                waiting.push(files.length)
                inFolder.push(...[...new Set(folders)].map(folder => folders.filter(each => each === folder).length))
            },
        },
    })
    await counting.ingest(write(Array.from({length: 2100}, (_, index) => `sample ${index % 700}`)))
    expect(waiting).toEqual([1000, 1000, 100])
    expect(Math.max(...inFolder)).toBe(250)
    expect(fs.readdirSync(staging)).toEqual([])
})
