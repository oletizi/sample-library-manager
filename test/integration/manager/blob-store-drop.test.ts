/** Letting go of one stored file: the only way in which the store ever loses anything. */
import {createHash, randomUUID} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {createCloner} from "@/manager/file-cloner"
import {refusal, runner} from "./library-lab"

const flushed: string[] = []
/** What happened to files and folders, in order. */
const events: string[] = []
jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    return {
        ...actual,
        open: async (file: string, ...others: readonly string[]) => {
            const handle = await actual.open(file, ...others)
            const sync = handle.sync.bind(handle)
            handle.sync = async () => {
                flushed.push(file)
                events.push('flush begins')
                await sync()
                events.push('flush ends')
            }
            return handle
        },
        unlink: async (file: string) => {
            await actual.unlink(file)
            events.push(`gone ${file}`)
        },
    }
})

const macOnly = process.platform === 'darwin' ? it : it.skip

let root: string
let dir: string
let store: BlobStore

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'store-')))
    dir = path.join(root, 'store')
    store = createBlobStore({dir, staging: path.join(root, 'staging'), cloner: createCloner(runner, false)})
})
afterEach(() => fs.rmSync(root, {recursive: true, force: true}))

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex')

function write(name: string, content: string): string {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), {recursive: true})
    fs.writeFileSync(file, content)
    return file
}

async function ingest(...texts: readonly string[]): Promise<void> {
    await store.ingest(texts.map(text => write(`from/${text}`, text)))
}

/** Everything below the temporary folder, with where links lead. */
const everything = (): readonly string[] => fs.readdirSync(root, {recursive: true, encoding: 'utf8'}).sort().map(name => {
    const file = path.join(root, name)
    const stats = fs.lstatSync(file)
    return `${name} ${stats.isSymbolicLink() ? fs.readlinkSync(file) : stats.isFile() ? fs.readFileSync(file, 'utf8') : ''}`
})

it('removes the one file and nothing else, also what is kept beside it, and its removal is on the disk when it returns', async () => {
    await ingest('kick', 'snare')
    fs.writeFileSync(`${store.pathOf(hashOf('kick'))}.damaged-${randomUUID()}`, '#ick')
    const before = everything()
    flushed.length = 0
    await store.drop(hashOf('kick'))
    expect(flushed).toEqual([path.dirname(store.pathOf(hashOf('kick')))])
    expect(before.filter(line => !everything().includes(line))).toEqual([expect.stringMatching(new RegExp(`/${hashOf('kick')} kick$`))])
    expect([await store.has(hashOf('kick')), await store.verify(hashOf('snare'))]).toEqual([false, true])
})

it('of many at once in one folder each waits for a flush that began once it was gone, and they share those', async () => {
    const names = Array.from({length: 40}, (_, index) => `ab${hashOf(`${index}`).slice(2)}`)
    fs.mkdirSync(path.join(dir, 'ab'), {recursive: true})
    names.forEach(name => fs.writeFileSync(store.pathOf(name), 'x'))
    events.length = 0
    await Promise.all(names.map(async name => {
        await store.drop(name)
        events.push(`done ${name}`)
    }))
    for (const name of names) {
        const after = events.slice(events.indexOf(`gone ${store.pathOf(name)}`), events.indexOf(`done ${name}`))
        expect(after.indexOf('flush ends', after.indexOf('flush begins'))).toBeGreaterThan(after.indexOf('flush begins'))
        expect(after).toContain('flush begins')
    }
    expect(events.filter(event => event === 'flush begins').length).toBeLessThan(names.length / 2)
})

it('one that is gone already is no error, nor one whose folder never was, and a damaged one goes like any other', async () => {
    await ingest('kick')
    const file = store.pathOf(hashOf('kick'))
    fs.rmSync(file)
    fs.writeFileSync(file, '#')
    await store.drop(hashOf('kick'))
    const before = everything()
    await store.drop(hashOf('kick'))
    await store.drop(hashOf('never there'))
    expect(everything()).toEqual(before)
})

it.each(['', '.', '..', '../from/kick', `${'a'.repeat(64)}/../..`, 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}\n`, `${hashOf('kick')}.damaged-1`])(
    'refuses %j, which is no content hash', async name => {
        await ingest('kick')
        const before = everything()
        expect(await refusal(store.drop(name))).toMatchObject({code: 'BAD_RECORD'})
        expect(everything()).toEqual(before)
    })

describe('what is no file of the store itself is refused and left', () => {
    const [hash, elsewhere] = [hashOf('kick'), 'elsewhere']

    it.each<[string, (file: string) => void]>([
        ['a link to a file', file => fs.symlinkSync(write(`${elsewhere}/kick`, 'kick'), file)],
        ['a link to nothing', file => fs.symlinkSync('/nowhere', file)],
        ['a folder', file => fs.mkdirSync(file)],
    ])('%s with the name', async (_, make) => {
        await ingest('kick')
        fs.rmSync(store.pathOf(hash))
        make(store.pathOf(hash))
        const before = everything()
        expect(await refusal(store.drop(hash))).toMatchObject({code: 'BAD_RECORD', details: [store.pathOf(hash)]})
        expect(everything()).toEqual(before)
    })

    it('a file below a folder of the store that is a link', async () => {
        await ingest('kick')
        const folder = path.dirname(store.pathOf(hash))
        fs.mkdirSync(path.join(root, elsewhere))
        fs.renameSync(folder, path.join(root, elsewhere, 'inner'))
        fs.symlinkSync(path.join(root, elsewhere, 'inner'), folder)
        const before = everything()
        expect(await refusal(store.drop(hash))).toMatchObject({code: 'BAD_RECORD'})
        expect(everything()).toEqual(before)
    })

    it('but the store as a whole can be a link', async () => {
        await ingest('kick')
        fs.renameSync(dir, path.join(root, elsewhere))
        fs.symlinkSync(path.join(root, elsewhere), dir)
        await store.drop(hash)
        expect(await store.has(hash)).toBe(false)
    })
})

describe('a copy that was made from the stored file keeps its audio', () => {
    async function expectApart(sharesBlocks: boolean): Promise<void> {
        await ingest('kick')
        const copy = path.join(root, 'folder', 'kick.wav')
        await createCloner(runner, sharesBlocks).clone([{from: store.pathOf(hashOf('kick')), to: copy}], path.join(root, 'cloning'))
        const [stored, made] = [fs.statSync(store.pathOf(hashOf('kick'))), fs.statSync(copy)]
        expect([stored.nlink, made.nlink, stored.ino === made.ino]).toEqual([1, 1, false])
        await store.drop(hashOf('kick'))
        expect(fs.readFileSync(copy, 'utf8')).toBe('kick')
    }

    it('where copies do not share their blocks', () => expectApart(false))
    macOnly('where they do', () => expectApart(true))
})
