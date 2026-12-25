import {createHash, randomFillSync} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {BlobStore, createBlobStore, hashFile} from "@/manager/blob-store"
import {createCloner, FileCloner, probeBlockSharing} from "@/manager/file-cloner"
import {moveWithoutReplacing} from "@/manager/files"
import {CommandRunner, createCommandRunner} from "@/manager/process"

const runner = createCommandRunner()
const macOnly = process.platform === 'darwin' ? test : test.skip
/** Root can read a file whatever its mode. */
const notRoot = process.getuid?.() === 0 ? test.skip : test

let root: string
let dir: string
let staging: string

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'))
    dir = path.join(root, 'store')
    staging = path.join(root, 'staging')
})

afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
})

function write(name: string, content: string | Buffer): string {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), {recursive: true})
    fs.writeFileSync(file, content)
    return file
}

function sha256(content: string): string {
    return createHash('sha256').update(content).digest('hex')
}

/** Every file below a folder. */
function files(folder: string): string[] {
    if (!fs.existsSync(folder)) {
        return []
    }
    return fs.readdirSync(folder, {withFileTypes: true}).flatMap(entry => {
        const full = path.join(folder, entry.name)
        return entry.isDirectory() ? files(full) : [full]
    })
}

test('hashFile gives the hash and size, of an empty file too', async () => {
    expect(await hashFile(write('a', 'abc'))).toEqual({hash: sha256('abc'), size: 3})
    expect(await hashFile(write('b', ''))).toEqual({hash: sha256(''), size: 0})
})

test('moving never replaces the target', async () => {
    const from = write('from', 'new')
    const to = write('to', 'old')
    await expect(moveWithoutReplacing(from, to)).rejects.toMatchObject({code: 'PATH_TAKEN', details: [to]})
    expect(fs.readFileSync(to, 'utf8')).toBe('old')
    expect(fs.readFileSync(from, 'utf8')).toBe('new')

    await moveWithoutReplacing(from, path.join(root, 'free'))
    expect(fs.existsSync(from)).toBe(false)
    expect(fs.readFileSync(path.join(root, 'free'), 'utf8')).toBe('new')
})

test('probing leaves the folder as it was, and a plain disk answer is a boolean', async () => {
    const probed = path.join(root, 'probed')
    fs.mkdirSync(probed)
    expect(typeof await probeBlockSharing(runner, probed)).toBe('boolean')
    expect(fs.readdirSync(probed)).toEqual([])
})

// The plain copy runs everywhere; sharing needs a disk that has it, which Linux CI does not.
const cloners: [string, boolean][] = [['plain copies', false]]
if (process.platform === 'darwin') {
    cloners.push(['shared blocks', true])
}

describe.each(cloners)('with %s', (_, sharesBlocks) => {
    let cloner: FileCloner
    let store: BlobStore

    beforeEach(() => {
        cloner = createCloner(runner, sharesBlocks)
        store = createBlobStore({dir, staging, cloner})
    })

    test('the same content twice is stored once', async () => {
        const one = write('one/meta.json', 'same')
        const two = write('two/meta.json', 'same')
        const other = write('other', 'different')
        const contents = await store.ingest([one, other, two])
        expect(contents.map(content => content.hash)).toEqual([sha256('same'), sha256('different'), sha256('same')])
        expect(await store.ingest([two])).toEqual([{hash: sha256('same'), size: 4}])
        expect(files(dir).sort()).toEqual([store.pathOf(sha256('same')), store.pathOf(sha256('different'))].sort())
        expect(store.pathOf(sha256('same'))).toBe(path.join(dir, sha256('same').slice(0, 2), sha256('same')))
        expect(files(staging)).toEqual([])
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('calls made at once can store the same content', async () => {
        const sources = Array.from({length: 20}, (_, i) => write(`s/${i}`, `content ${i % 2}`))
        const results = await Promise.all([store.ingest(sources), store.ingest(sources), store.ingest(sources)])
        expect(results[1]).toEqual(results[0])
        expect(results[2]).toEqual(results[0])
        expect(files(dir)).toHaveLength(2)
        expect(await store.verify(sha256('content 1'))).toBe(true)
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('stored files are mode 0444', async () => {
        const source = write('a', 'abc')
        fs.chmodSync(source, 0o755)
        const [{hash}] = await store.ingest([source])
        expect(fs.statSync(store.pathOf(hash)).mode & 0o777).toBe(0o444)
    })

    test('ingest leaves the source unchanged', async () => {
        const source = write('a', 'abc')
        const before = fs.statSync(source)
        await store.ingest([source])
        const after = fs.statSync(source)
        expect(fs.readFileSync(source, 'utf8')).toBe('abc')
        expect([after.ino, after.mode, after.mtimeMs, after.nlink])
            .toEqual([before.ino, before.mode, before.mtimeMs, before.nlink])
    })

    test('an empty file is stored', async () => {
        const [content] = await store.ingest([write('empty', '')])
        expect(content).toEqual({hash: sha256(''), size: 0})
        expect(await store.has(content.hash)).toBe(true)
        expect(await store.verify(content.hash)).toBe(true)
    })

    test('verify is false after a stored byte is changed', async () => {
        const [{hash}] = await store.ingest([write('a', 'abc')])
        expect(await store.verify(hash)).toBe(true)
        fs.chmodSync(store.pathOf(hash), 0o644)
        fs.writeFileSync(store.pathOf(hash), 'abd')
        expect(await store.verify(hash)).toBe(false)
    })

    test.each([['truncated', 'ab'], ['altered without changing size', 'abd']])(
        'ingest heals a stored copy that was %s, and keeps the damaged file', async (_, damaged) => {
            const source = write('a', 'abc')
            const [{hash}] = await store.ingest([source])
            fs.chmodSync(store.pathOf(hash), 0o644)
            fs.writeFileSync(store.pathOf(hash), damaged)

            expect(await store.ingest([source, write('again', 'abc')]))
                .toEqual([{hash, size: 3}, {hash, size: 3}])

            expect(await store.verify(hash)).toBe(true)
            expect(fs.statSync(store.pathOf(hash)).mode & 0o777).toBe(0o444)
            const kept = files(dir).filter(file => file !== store.pathOf(hash))
            expect(kept).toEqual([expect.stringMatching(new RegExp(`${hash}[.]damaged-[0-9a-f-]{36}$`))])
            expect(fs.readFileSync(kept[0], 'utf8')).toBe(damaged)
            expect(fs.readFileSync(source, 'utf8')).toBe('abc')
            expect(fs.readdirSync(staging)).toEqual([])
        })

    notRoot('a stored copy that cannot be read is damaged, and ingest heals it', async () => {
        const source = write('a', 'abc')
        const [{hash}] = await store.ingest([source])
        fs.chmodSync(store.pathOf(hash), 0o000)
        expect(await store.verify(hash)).toBe(false)

        await store.ingest([source])

        expect(await store.verify(hash)).toBe(true)
        expect(files(dir)).toHaveLength(2)
    })

    test('content that was never stored is neither there nor verified', async () => {
        expect(await store.has(sha256('nothing'))).toBe(false)
        expect(await store.verify(sha256('nothing'))).toBe(false)
        expect(() => store.pathOf('../x')).toThrow('Not a content hash')
    })

    test('a missing source is an error naming it, and nothing is stored', async () => {
        const missing = path.join(root, 'not-here')
        await expect(store.ingest([write('a', 'abc'), missing])).rejects
            .toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('No such file')})
        expect(files(dir)).toEqual([])
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('an interrupted ingest leaves no file under a final name', async () => {
        const failing: FileCloner = {
            sharesBlocks,
            clone: async (pairs, stagingDir) => {
                await cloner.clone(pairs, stagingDir)
                throw new Error('interrupted')
            },
        }
        const interrupted = createBlobStore({dir, staging, cloner: failing})
        await expect(interrupted.ingest([write('a', 'abc')])).rejects.toThrow('interrupted')
        expect(files(dir)).toEqual([])
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('clone handles names with a leading dash, quotes and accents', async () => {
        const names = ['-r', '--help', 'it\'s "here".wav', 'Basse e\u0301lectrique.wav', 'a b ', '*', '$HOME', 'x\ny']
        const pairs = names.map(name => ({from: write(`in/${name}`, name), to: path.join(root, 'out', name)}))
        await cloner.clone(pairs, staging)
        expect(pairs.map(pair => fs.readFileSync(pair.to, 'utf8'))).toEqual(names)

        const relative = {from: path.relative(process.cwd(), pairs[0].from), to: path.join(root, 'out', '-again')}
        await cloner.clone([relative], staging)
        expect(fs.readFileSync(relative.to, 'utf8')).toBe('-r')
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('clone keeps apart names that the disk may treat as one', async () => {
        const names = ['one/Kick.wav', 'two/kick.wav', 'three/straße', 'four/STRASSE', 'five/\u00e9', 'six/E\u0301']
        const pairs = names.map((name, i) => ({from: write(`in/${name}`, name), to: path.join(root, 'out', `${i}`)}))
        await cloner.clone(pairs, staging)
        expect(pairs.map(pair => fs.readFileSync(pair.to, 'utf8'))).toEqual(names)
    })

    test('clone handles 2,500 pairs, including one source to many targets', async () => {
        const shared = write('in/shared', 'shared')
        const pairs = Array.from({length: 2500}, (_, i) => ({
            from: i < 2400 ? write(`in/${i}`, `${i}`) : shared,
            to: path.join(root, 'out', `${i % 7}`, `${i}`),
        }))
        await cloner.clone(pairs, staging)
        expect(files(path.join(root, 'out'))).toHaveLength(2500)
        expect(pairs.every((pair, i) => fs.readFileSync(pair.to, 'utf8') === (i < 2400 ? `${i}` : 'shared'))).toBe(true)
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('clone does not overwrite', async () => {
        const to = write('to', 'old')
        await expect(cloner.clone([{from: write('from', 'new'), to}], staging))
            .rejects.toMatchObject({code: 'PATH_TAKEN', message: expect.stringContaining(to)})
        expect(fs.readFileSync(to, 'utf8')).toBe('old')
        expect(fs.readdirSync(staging)).toEqual([])
    })

    test('editing a clone leaves the stored file unchanged', async () => {
        const [{hash}] = await store.ingest([write('a', 'abc')])
        const copy = path.join(root, 'copy')
        await cloner.clone([{from: store.pathOf(hash), to: copy}], staging)
        fs.chmodSync(copy, 0o644)
        fs.writeFileSync(copy, 'edited')
        expect(await store.verify(hash)).toBe(true)
    })

    macOnly('a file locked in the Finder is stored, and stays locked itself', async () => {
        const source = write('a', 'abc')
        await runner.run('/usr/bin/chflags', ['uchg', source])
        try {
            const [{hash}] = await store.ingest([source])
            expect(await store.verify(hash)).toBe(true)
            expect(fs.readdirSync(staging)).toEqual([])
            expect(() => fs.writeFileSync(source, 'x')).toThrow()
        } finally {
            await runner.run('/usr/bin/chflags', ['nouchg', source])
        }
    })
})

macOnly('a failing unlock keeps the error of the copy and still empties staging', async () => {
    const unlockFails: CommandRunner = {
        run: (command, args, options) => command.endsWith('chflags')
            ? Promise.reject(new Error('unlock failed'))
            : runner.run(command, args, options),
    }
    const pairs = [write('a', 'abc'), path.join(root, 'not-here')]
        .map((from, i) => ({from, to: path.join(root, 'out', `${i}`)}))
    await expect(createCloner(unlockFails, true).clone(pairs, staging))
        .rejects.toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('not-here')})
    expect(fs.readdirSync(staging)).toEqual([])
})

async function usedBytes(folder: string): Promise<number> {
    await runner.run('sync', [])
    const {blocks, bfree, bsize} = await fs.promises.statfs(folder)
    return (blocks - bfree) * bsize
}

macOnly('clones take no extra space on APFS', async () => {
    const source = path.join(root, 'big')
    const chunk = Buffer.alloc(8 * 1024 * 1024)
    for (let i = 0; i < 25; i++) {
        fs.appendFileSync(source, randomFillSync(chunk))
    }
    const cloner = createCloner(runner, true)
    const store = createBlobStore({dir, staging, cloner})
    const [{hash}] = await store.ingest([source])
    fs.rmSync(source)

    expect(await probeBlockSharing(runner, root)).toBe(true)

    // Other programs use this disk, so one measurement can be far off: it is taken up to three times, and
    // one under the limit passes. Full copies would take 600 MB every time. Earlier clones are kept, as
    // space freed late by removing them could hide that.
    const taken: number[] = []
    while (taken.length < 3 && !taken.some(bytes => bytes < 50 * 1024 * 1024)) {
        const usedBefore = await usedBytes(root)
        await cloner.clone([1, 2, 3].map(i => ({
            from: store.pathOf(hash),
            to: path.join(root, 'clones', `${taken.length}-${i}`),
        })), staging)
        taken.push(await usedBytes(root) - usedBefore)
    }
    expect(Math.min(...taken)).toBeLessThan(50 * 1024 * 1024)
}, 120000)
