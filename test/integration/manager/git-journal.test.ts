import {randomUUID} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {createJournal, GitJournal, openJournal} from "@/manager/git-journal"
import {CommandRunner, createCommandRunner} from "@/manager/process"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeMeta, SampleRecord} from "@/manager/types"

const runner = createCommandRunner()
const machine = {id: '00000000-0000-4000-8000-000000000001', name: 'test machine'}
const meta: ChangeMeta = {version: 1, kind: 'add', machine: machine.id, summary: 'add samples'}

function record(file: string, digit: string, size = 10): SampleRecord {
    return {id: randomUUID(), path: file, content: {hash: digit.repeat(64), size}, deleted: false}
}

const a = record('drums/a.wav', 'a', 1)
const b = record('drums/b.wav', 'b', 2)
const c = record('Basse électrique/c.wav', 'c', 3)

let root: string
let dir: string
let journal: GitJournal

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'))
    dir = path.join(root, 'journal.git')
    journal = await createJournal(runner, dir, machine)
})

afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
})

async function git(args: string[], input?: string): Promise<string> {
    const out = await runner.run('git', [`--git-dir=${dir}`, ...args], input === undefined ? {} : {input: [input]})
    return out.toString().trim()
}

/** Puts a commit with the given files and message on main, bypassing the journal's checks. */
async function commitRaw(files: Record<string, string>, message: string): Promise<string> {
    const head = await journal.head()
    const stream = [`commit refs/heads/main\ncommitter x <x@machine.invalid> 0 +0000\n`,
        `data ${Buffer.byteLength(message)}\n${message}\nfrom ${head}\n`]
    for (const [name, text] of Object.entries(files)) {
        stream.push(`M 100644 inline ${name}\ndata ${Buffer.byteLength(text)}\n${text}\n`)
    }
    await git(['fast-import', '--quiet'], stream.join(''))
    return journal.head()
}

const goodMessage = `raw\n\n${JSON.stringify(meta)}\n`

async function tmpRefs(): Promise<string> {
    return git(['for-each-ref', 'refs/tmp'])
}

describe('a new journal', () => {
    test('has one init change, the format file and no records', async () => {
        const changes = await journal.changes()
        expect(changes).toHaveLength(1)
        expect(changes[0]).toMatchObject({kind: 'init', version: 1, machine: machine.id, id: await journal.head()})
        expect((await journal.records()).size).toBe(0)
        expect(await journal.deltas(changes[0].id)).toEqual([])
        expect(await git(['cat-file', 'blob', 'main:format'])).toBe('1')
        expect(await git(['config', 'core.fsync'])).toBe('committed')
        expect(await journal.problems()).toEqual([])
    })

    test('is refused where the folder is not empty', async () => {
        await expect(createJournal(runner, root, machine)).rejects.toMatchObject({code: 'ALREADY_EXISTS'})
        await expect(createJournal(runner, dir, machine)).rejects.toMatchObject({code: 'ALREADY_EXISTS'})
    })

    test('is refused with git older than 2.38', async () => {
        const old: CommandRunner = {
            run: (command, args, options) => args[0] === 'version'
                ? Promise.resolve(Buffer.from('git version 2.37.9\n'))
                : runner.run(command, args, options),
        }
        await expect(createJournal(old, path.join(root, 'other'), machine))
            .rejects.toMatchObject({code: 'TOOL_MISSING'})
    })
})

describe('openJournal', () => {
    test('opens an existing journal', async () => {
        await journal.commit(await journal.head(), meta, [a])
        const opened = await openJournal(runner, dir, machine)
        expect((await opened.records()).get(a.id)).toEqual(a)
    })

    test('throws NO_LIBRARY where there is no journal', async () => {
        await expect(openJournal(runner, path.join(root, 'none'), machine)).rejects.toMatchObject({code: 'NO_LIBRARY'})
        await expect(openJournal(runner, root, machine)).rejects.toMatchObject({code: 'NO_LIBRARY'})
    })

    test.each(['2\n', '1', '1\n\n'])('throws BAD_RECORD for the format %j', async format => {
        await commitRaw({format}, goodMessage)
        await expect(openJournal(runner, dir, machine)).rejects.toMatchObject({code: 'BAD_RECORD'})
    })
})

describe('records', () => {
    test('round-trips 3 records', async () => {
        await journal.commit(await journal.head(), meta, [a, b, c])
        expect(await journal.records()).toEqual(new Map([a, b, c].map(r => [r.id, r])))
        expect(await git(['cat-file', 'blob', `main:${journalFile(c.id)}`])).toBe(serializeRecord(c).trim())
        expect(await tmpRefs()).toBe('')
    })

    test('records(at) shows an earlier state', async () => {
        const first = await journal.commit(await journal.head(), meta, [a])
        await journal.commit(first, meta, [{...a, path: 'moved.wav'}, b])
        expect(await journal.records(first)).toEqual(new Map([[a.id, a]]))
        expect((await journal.records()).get(a.id)?.path).toBe('moved.wav')
    })

    test('deltas reports before and after for add, move and delete', async () => {
        const added = await journal.commit(await journal.head(), meta, [a])
        const moved = {...a, path: 'moved.wav'}
        const movedIn = await journal.commit(added, meta, [moved])
        const deleted = {...moved, deleted: true}
        const deletedIn = await journal.commit(movedIn, meta, [deleted])
        expect(await journal.deltas(added)).toEqual([{before: null, after: a}])
        expect(await journal.deltas(movedIn)).toEqual([{before: a, after: moved}])
        expect(await journal.deltas(deletedIn)).toEqual([{before: moved, after: deleted}])
    })

    test('contents lists every content in any version', async () => {
        const first = await journal.commit(await journal.head(), meta, [a, b])
        await journal.commit(first, meta, [{...a, content: c.content}])
        expect(await journal.contents())
            .toEqual(new Map([a, b, c].map(r => [r.content.hash, r.content.size])))
    })

    test.each([
        ['text that is not a record', journalFile(a.id), 'nonsense\n'],
        ['a record filed in the wrong folder', `records/zz/zz/${a.id}`, serializeRecord(a)],
    ])('%s is BAD_RECORD, and problems() reports it', async (_, file, text) => {
        await commitRaw({[file]: text}, goodMessage)
        await expect(journal.records()).rejects.toMatchObject({code: 'BAD_RECORD', details: [a.id]})
        await expect(journal.deltas(await journal.head())).rejects.toMatchObject({code: 'BAD_RECORD'})
        expect((await journal.problems()).join('\n')).toContain(a.id)
    })

    test('problems() still reports a malformed record that was since repaired', async () => {
        await commitRaw({[journalFile(a.id)]: 'nonsense\n'}, goodMessage)
        await journal.commit(await journal.head(), meta, [a])
        expect((await journal.records()).size).toBe(1)
        expect((await journal.problems()).join('\n')).toContain(a.id)
    })
})

describe('commit', () => {
    test('refuses to commit on a stale head', async () => {
        const h = await journal.head()
        await journal.commit(h, meta, [a])
        await expect(journal.commit(h, meta, [b])).rejects.toMatchObject({code: 'STALE_PLAN'})
        expect((await journal.records()).size).toBe(1)
        expect(await tmpRefs()).toBe('')
    })

    test('a head that moves while committing is STALE_PLAN', async () => {
        const h = await journal.head()
        let moved = false
        const racing: CommandRunner = {
            async run(command, args, options) {
                if (!moved && args.includes('fast-import')) {
                    moved = true
                    await journal.commit(h, meta, [a])
                }
                return runner.run(command, args, options)
            },
        }
        const second = await openJournal(racing, dir, machine)
        await expect(second.commit(h, meta, [b])).rejects.toMatchObject({code: 'STALE_PLAN'})
        expect([...(await journal.records()).keys()]).toEqual([a.id])
        expect(await tmpRefs()).toBe('')
    })

    test('another failure to move the head is COMMAND_FAILED', async () => {
        const h = await journal.head()
        fs.writeFileSync(path.join(dir, 'refs', 'heads', 'main.lock'), '')
        await expect(journal.commit(h, meta, [a])).rejects.toMatchObject({code: 'COMMAND_FAILED'})
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    test('writes nothing when the records cannot all be read', async () => {
        const h = await journal.head()

        function* failing(): Generator<SampleRecord> {
            yield a
            throw new Error('lost')
        }

        await expect(journal.commit(h, meta, failing())).rejects.toThrow('lost')
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    test.each([
        ['path', {...b, path: 'x\nstate deleted'}],
        ['id', {...b, id: 'x\nD format'}],
    ])('writes nothing when a record has a bad %s', async (_, bad) => {
        const h = await journal.head()
        await expect(journal.commit(h, meta, [a, bad])).rejects.toMatchObject({code: 'BAD_RECORD'})
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    test('signs with the machine', async () => {
        await journal.commit(await journal.head(), meta, [a])
        const line = 'test machine <00000000-0000-4000-8000-000000000001@machine.invalid>'
        expect(await git(['log', '-1', '--format=%an <%ae>%n%cn <%ce>'])).toBe(`${line}\n${line}`)
    })
})

describe('changes', () => {
    test('changes returns meta unchanged, including a summary with quotes and accents', async () => {
        const full: ChangeMeta = {
            version: 1, kind: 'undo', machine: machine.id, summary: 'undo "Déplacé" \\ \'été\'',
            target: await journal.head(), path: 'Basse électrique',
        }
        const id = await journal.commit(await journal.head(), full, [a])
        const [newest, oldest] = await journal.changes()
        const {id: newestId, at, ...rest} = newest
        expect(newestId).toBe(id)
        expect(rest).toEqual(full)
        expect(Math.abs(at.getTime() - Date.now())).toBeLessThan(60_000)
        expect(oldest.kind).toBe('init')
        expect(await git(['log', '-1', '--format=%B'])).toBe(`${full.summary}\n\n${JSON.stringify(full)}`)
    })

    test.each(['two\nlines', 'ends in newlines\n\n', '\n\n{"version":1}', 'a\0b\r\u2028c', ''])(
        'keeps the summary %j', async summary => {
            await journal.commit(await journal.head(), {...meta, summary}, [a])
            expect((await journal.changes())[0].summary).toBe(summary)
        })

    test.each([
        'no json\n',
        'x\n\nnull\n',
        `x\n\n${JSON.stringify({...meta, version: 2})}\n`,
        `x\n\n${JSON.stringify({...meta, kind: 'rename'})}\n`,
        `x\n\n${JSON.stringify({...meta, target: 7})}\n`,
    ])('the metadata %j is BAD_RECORD, and problems() reports it', async message => {
        const id = await commitRaw({}, message)
        await expect(journal.changes()).rejects.toMatchObject({code: 'BAD_RECORD', details: [id]})
        expect((await journal.problems()).join('\n')).toContain(id)
    })
})

describe('change IDs', () => {
    test('an unknown change ID throws NOT_FOUND', async () => {
        const unreachable = await git(['-c', 'user.name=x', '-c', 'user.email=x@machine.invalid',
            'commit-tree', '-m', 'x', 'main^{tree}'])
        const tree = await git(['rev-parse', 'main^{tree}'])
        for (const id of ['0'.repeat(40), unreachable, tree, 'main', '--all', (await journal.head()).slice(0, 12)]) {
            await expect(journal.records(id)).rejects.toMatchObject({code: 'NOT_FOUND'})
            await expect(journal.deltas(id)).rejects.toMatchObject({code: 'NOT_FOUND'})
            await expect(journal.commit(id, meta, [a])).rejects.toMatchObject({code: 'NOT_FOUND'})
        }
    })
})

describe('git settings and hooks', () => {
    test('ignores the owner\'s git settings and has no hooks', async () => {
        const home = path.join(root, 'home')
        const hooks = path.join(home, 'hooks')
        const marker = path.join(home, 'marker')
        fs.mkdirSync(hooks, {recursive: true})
        fs.writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, {mode: 0o755})
        fs.writeFileSync(path.join(home, '.gitconfig'), `[core]\n\thooksPath = ${hooks}\n`)
        const saved = process.env.HOME
        process.env.HOME = home
        try {
            await journal.commit(await journal.head(), meta, [a])
        } finally {
            process.env.HOME = saved
        }
        expect(fs.existsSync(marker)).toBe(false)
        expect(fs.existsSync(path.join(dir, 'hooks'))).toBe(false)
    })

    test('problems() reports a hook file', async () => {
        fs.mkdirSync(path.join(dir, 'hooks'))
        fs.writeFileSync(path.join(dir, 'hooks', 'post-update'), '')
        expect(await journal.problems()).toEqual([expect.stringContaining('post-update')])
    })

    test('problems() reports what fsck finds', async () => {
        await journal.commit(await journal.head(), meta, [a])
        const blob = await git(['rev-parse', `main:${journalFile(a.id)}`])
        fs.rmSync(path.join(dir, 'objects', blob.slice(0, 2), blob.slice(2)))
        expect((await journal.problems()).join('\n')).toContain(blob)
    })
})
