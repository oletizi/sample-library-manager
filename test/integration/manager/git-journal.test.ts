import {randomUUID} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {createJournal, GitJournal, openJournal} from "@/manager/journal/git-journal"
import {ManagerError} from "@/manager/errors"
import {ShownDelta} from "@/manager/merge/types"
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
    journal = await createJournal(runner, dir, machine, () => new Date())
})

afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
})

async function git(args: string[], input?: string): Promise<string> {
    const out = await runner.run('git', [`--git-dir=${dir}`, ...args], input === undefined ? {} : {input: [input]})
    return out.toString().trim()
}

/** An ordinary change of these records. */
function records(...changed: SampleRecord[]): ShownDelta {
    return {records: changed, conflicts: new Map()}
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
        expect(await git(['cat-file', 'blob', 'main:format'])).toBe('3')
        expect(await git(['config', 'core.fsync'])).toBe('committed,reference')
        expect(await git(['config', 'core.fsyncMethod'])).toBe('fsync')
        expect(await journal.problems()).toEqual([])
    })

    test('is refused where the folder is not empty', async () => {
        await expect(createJournal(runner, root, machine, () => new Date())).rejects.toMatchObject({code: 'ALREADY_EXISTS'})
        await expect(createJournal(runner, dir, machine, () => new Date())).rejects.toMatchObject({code: 'ALREADY_EXISTS'})
    })

    test('uses SHA-1 where git defaults to another object format', async () => {
        const sha256: CommandRunner = {
            run: (command, args, options) =>
                runner.run(command, args, {...options, env: {GIT_DEFAULT_HASH: 'sha256'}}),
        }
        const made = await createJournal(sha256, path.join(root, 'sha'), machine, () => new Date())
        expect(await made.head()).toMatch(/^[0-9a-f]{40}$/)
        await made.commit(await made.head(), meta, records(a))
        expect((await made.records()).size).toBe(1)
    })

    test('is refused with git older than 2.38', async () => {
        const old: CommandRunner = {
            run: (command, args, options) => args.includes('version')
                ? Promise.resolve(Buffer.from('git version 2.37.9\n'))
                : runner.run(command, args, options),
        }
        await expect(createJournal(old, path.join(root, 'other'), machine, () => new Date()))
            .rejects.toMatchObject({code: 'TOOL_MISSING'})
    })
})

describe('openJournal', () => {
    test('opens an existing journal', async () => {
        await journal.commit(await journal.head(), meta, records(a))
        const opened = await openJournal(runner, dir, machine, () => new Date())
        expect((await opened.records()).get(a.id)).toEqual(a)
    })

    test('throws NO_LIBRARY where there is no journal', async () => {
        await expect(openJournal(runner, path.join(root, 'none'), machine, () => new Date())).rejects.toMatchObject({code: 'NO_LIBRARY'})
        await expect(openJournal(runner, root, machine, () => new Date())).rejects.toMatchObject({code: 'NO_LIBRARY'})
    })

    test.each([
        ['empty', ''],
        ['zero-filled', '\0'.repeat(41)],
        ['naming a missing commit', `${'1'.repeat(40)}\n`],
        ['absent', null],
    ])('throws BAD_RECORD, not NO_LIBRARY, when the branch is %s', async (_, content) => {
        const ref = path.join(dir, 'refs', 'heads', 'main')
        if (content === null) {
            fs.rmSync(ref)
        } else {
            fs.writeFileSync(ref, content)
        }
        await expect(openJournal(runner, dir, machine, () => new Date())).rejects.toMatchObject({
            code: 'BAD_RECORD', message: expect.stringMatching(/damaged.*history may be recoverable/),
        })
    })

    test.each(['4\n', '3', '3\n\n', '2\n', '1\n', '1'])('throws BAD_RECORD for the format %j', async format => {
        await commitRaw({format}, goodMessage)
        await expect(openJournal(runner, dir, machine, () => new Date())).rejects.toMatchObject({code: 'BAD_RECORD'})
    })
})

describe('records', () => {
    test('round-trips 3 records', async () => {
        await journal.commit(await journal.head(), meta, records(a, b, c))
        expect(await journal.records()).toEqual(new Map([a, b, c].map(r => [r.id, r])))
        expect(await git(['cat-file', 'blob', `main:${journalFile(c.id)}`])).toBe(serializeRecord(c).trim())
        expect(await tmpRefs()).toBe('')
    })

    test('records(at) shows an earlier state', async () => {
        const first = await journal.commit(await journal.head(), meta, records(a))
        await journal.commit(first, meta, records({...a, path: 'moved.wav'}, b))
        expect(await journal.records(first)).toEqual(new Map([[a.id, a]]))
        expect((await journal.records()).get(a.id)?.path).toBe('moved.wav')
    })

    test('deltas reports before and after for add, move and delete', async () => {
        const added = await journal.commit(await journal.head(), meta, records(a))
        const moved = {...a, path: 'moved.wav'}
        const movedIn = await journal.commit(added, meta, records(moved))
        const deleted = {...moved, deleted: true}
        const deletedIn = await journal.commit(movedIn, meta, records(deleted))
        expect(await journal.deltas(added)).toEqual([{before: null, after: a}])
        expect(await journal.deltas(movedIn)).toEqual([{before: a, after: moved}])
        expect(await journal.deltas(deletedIn)).toEqual([{before: moved, after: deleted}])
    })

    test('contents lists every content in any version', async () => {
        const first = await journal.commit(await journal.head(), meta, records(a, b))
        await journal.commit(first, meta, records({...a, content: c.content}))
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
        await journal.commit(await journal.head(), meta, records(a))
        expect((await journal.records()).size).toBe(1)
        expect((await journal.problems()).join('\n')).toContain(a.id)
    })
})

describe('commit', () => {
    test('refuses to commit on a stale head', async () => {
        const h = await journal.head()
        await journal.commit(h, meta, records(a))
        await expect(journal.commit(h, meta, records(b))).rejects.toMatchObject({code: 'STALE_PLAN'})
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
                    await journal.commit(h, meta, records(a))
                }
                return runner.run(command, args, options)
            },
        }
        const second = await openJournal(racing, dir, machine, () => new Date())
        await expect(second.commit(h, meta, records(b))).rejects.toMatchObject({code: 'STALE_PLAN'})
        expect([...(await journal.records()).keys()]).toEqual([a.id])
        expect(await tmpRefs()).toBe('')
    })

    test('another failure to move the head is COMMAND_FAILED', async () => {
        const h = await journal.head()
        fs.writeFileSync(path.join(dir, 'refs', 'heads', 'main.lock'), '')
        await expect(journal.commit(h, meta, records(a))).rejects.toMatchObject({code: 'COMMAND_FAILED'})
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    /** Moves the branch as asked, runs `then`, and reports the update as failed. */
    function failingAfterUpdate(then: () => Promise<unknown>): CommandRunner {
        return {
            async run(command, args, options) {
                const out = await runner.run(command, args, options)
                if (args.includes('--stdin') && args.includes('update-ref')) {
                    await then()
                    throw new ManagerError('COMMAND_FAILED', 'git failed late')
                }
                return out
            },
        }
    }

    test.each([
        ['and is still the head', false],
        ['and another change follows it', true],
    ])('returns the change when the branch moved although git failed, %s', async (_, followed) => {
        const h = await journal.head()
        const late = failingAfterUpdate(async () => {
            if (followed) {
                await journal.commit(await journal.head(), meta, records(b))
            }
        })
        const id = await (await openJournal(late, dir, machine, () => new Date())).commit(h, meta, records(a))
        expect(await journal.records(id)).toEqual(new Map([[a.id, a]]))
        expect(await journal.head() === id).toBe(!followed)
        expect(await tmpRefs()).toBe('')
    })

    test('keeps the first error when the head cannot be read afterwards', async () => {
        const first = new ManagerError('COMMAND_FAILED', 'update failed')
        let failed = false
        const broken: CommandRunner = {
            async run(command, args, options) {
                if (args.includes('--stdin') && args.includes('update-ref')) {
                    failed = true
                    throw first
                }
                if (failed && args.includes('rev-parse')) {
                    throw new ManagerError('COMMAND_FAILED', 'head unreadable')
                }
                return runner.run(command, args, options)
            },
        }
        const h = await journal.head()
        const opened = await openJournal(broken, dir, machine, () => new Date())
        await expect(opened.commit(h, meta, records(a))).rejects.toBe(first)
        expect(await tmpRefs()).toBe('')
    })

    test('writes nothing when two records have the same ID', async () => {
        const h = await journal.head()
        await expect(journal.commit(h, meta, records(a, {...a, path: 'other.wav'})))
            .rejects.toMatchObject({code: 'BAD_RECORD', details: [a.id]})
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    test('writes nothing when the records cannot all be read', async () => {
        const h = await journal.head()

        const failing: SampleRecord = {
            ...b,
            get path(): string {
                throw new Error('lost')
            },
        }
        await expect(journal.commit(h, meta, records(a, failing))).rejects.toThrow('lost')
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    test.each([
        ['path', {...b, path: 'x\nstate deleted'}],
        ['id', {...b, id: 'x\nD format'}],
    ])('writes nothing when a record has a bad %s', async (_, bad) => {
        const h = await journal.head()
        await expect(journal.commit(h, meta, records(a, bad))).rejects.toMatchObject({code: 'BAD_RECORD'})
        expect(await journal.head()).toBe(h)
        expect(await tmpRefs()).toBe('')
    })

    it('refuses to record a change that others would refuse: the branch stays, and no temporary ref is left', async () => {
        const first = await journal.commit(await journal.head(), meta, records(a))
        const second = await journal.commit(first, meta, records(b))
        const paths = [{value: 'drums/a.wav', change: first}, {value: 'drums/z.wav', change: second}]
            .sort((one, other) => one.change < other.change ? -1 : 1)
        const naming: ShownDelta = {records: [], conflicts: new Map([[a.id, {id: a.id, path: paths}]])}
        await expect(journal.commit(second, meta, naming)).rejects.toMatchObject({
            code: 'BAD_RECORD', message: expect.stringContaining('did not write that'), details: [a.id],
        })
        expect(await journal.head()).toBe(second)
        expect(await tmpRefs()).toBe('')
    })

    it('checks a merge of its own against the whole library before the branch moves', async () => {
        const start = await journal.head()
        const otherDir = path.join(root, 'other.git')
        fs.cpSync(dir, otherDir, {recursive: true})
        const otherMachine = {id: '00000000-0000-4000-8000-000000000002', name: 'other machine'}
        const other = await openJournal(runner, otherDir, otherMachine, () => new Date())
        const samePlace = {...b, path: a.path}
        await other.commit(start, {...meta, machine: otherMachine.id}, records(samePlace))
        const ours = await journal.commit(start, meta, records(a))
        const theirs = await journal.receive({kind: 'folder', folder: otherDir}, otherMachine.id)
        // Each is as one of the two has it, but no folder can show both, so one would hide the other.
        const merge: ChangeMeta = {...meta, kind: 'merge', from: otherMachine.id}
        await expect(journal.commit(ours, merge, records(samePlace), theirs)).rejects.toMatchObject({
            code: 'BAD_RECORD', message: expect.stringContaining('is not shown'),
        })
        expect(await journal.head()).toBe(ours)
        expect(await tmpRefs()).toBe('')
    })

    test('signs with the machine', async () => {
        await journal.commit(await journal.head(), meta, records(a))
        const line = 'test machine <00000000-0000-4000-8000-000000000001@machine.invalid>'
        expect(await git(['log', '-1', '--format=%an <%ae>%n%cn <%ce>'])).toBe(`${line}\n${line}`)
    })
})

describe('changes', () => {
    test('changes returns meta unchanged, including a summary with quotes and accents', async () => {
        const parent = await journal.head()
        const full: ChangeMeta = {
            version: 1, kind: 'undo', machine: machine.id, summary: 'undo "Déplacé" \\ \'été\'',
            target: parent, path: 'Basse électrique',
        }
        const id = await journal.commit(await journal.head(), full, records(a))
        const [newest, oldest] = await journal.changes()
        const {id: newestId, at, ...rest} = newest
        expect(newestId).toBe(id)
        expect(rest).toEqual({...full, machineName: machine.name, parents: [parent]})
        expect(Math.abs(at.getTime() - Date.now())).toBeLessThan(60_000)
        expect(oldest).toMatchObject({kind: 'init', parents: []})
        expect(await git(['log', '-1', '--format=%B'])).toBe(`${full.summary}\n\n${JSON.stringify(full)}`)
    })

    test.each(['two\nlines', 'ends in newlines\n\n', '\n\n{"version":1}', 'a\0b\r\u2028c', ''])(
        'keeps the summary %j', async summary => {
            await journal.commit(await journal.head(), {...meta, summary}, records(a))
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
            await expect(journal.commit(id, meta, records(a))).rejects.toMatchObject({code: 'NOT_FOUND'})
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
            await journal.commit(await journal.head(), meta, records(a))
        } finally {
            process.env.HOME = saved
        }
        expect(fs.existsSync(marker)).toBe(false)
        expect(fs.existsSync(path.join(dir, 'hooks'))).toBe(false)
    })

    test('runs no hook named by the journal\'s own config, and problems() reports the setting', async () => {
        const hooks = path.join(root, 'own-hooks')
        const marker = path.join(root, 'marker')
        fs.mkdirSync(hooks)
        fs.writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, {mode: 0o755})
        fs.appendFileSync(path.join(dir, 'config'), `[core]\n\thooksPath = ${hooks}\n`)
        const opened = await openJournal(runner, dir, machine, () => new Date())
        await opened.commit(await opened.head(), meta, records(a))
        expect(await opened.problems()).toEqual([expect.stringContaining(hooks)])
        expect(fs.existsSync(marker)).toBe(false)
    })

    test('problems() reports a warning from a successful fsck', async () => {
        const blob = await git(['hash-object', '-w', '--stdin'], 'x')
        const tree = await git(['mktree'], `100644 blob ${blob}\t.\n`)
        // Nothing leads to it, as to what is left of a history that was refused.
        expect(await journal.problems()).toEqual([])
        const id = await git(['-c', 'user.name=x', '-c', 'user.email=x@machine.invalid', 'commit-tree', tree, '-m', goodMessage])
        await git(['update-ref', `refs/machines/${randomUUID()}`, id])
        expect(await journal.problems()).toEqual([expect.stringContaining(tree)])
    })

    test.each(['main', 'received'])('problems() reports a missing and a damaged object that %s leads to, among others', async from => {
        const ref = from === 'main' ? 'refs/heads/main' : `refs/machines/${randomUUID()}`
        const start = await journal.head()
        await journal.commit(start, meta, records(a))
        if (from === 'received') {
            await git(['update-ref', ref, 'main'])
            await git(['update-ref', 'refs/heads/main', start])
        }
        const file = (oid: string) => path.join(dir, 'objects', oid.slice(0, 2), oid.slice(2))
        // Damaged itself, and left by nobody that we know of.
        const [stray, lost] = [await git(['hash-object', '-w', '--stdin'], 'stray'), await git(['hash-object', '-w', '--stdin'], 'lost')]
        const tree = await git(['mktree'], `100644 blob ${lost}\tx\n`)
        fs.chmodSync(file(stray), 0o644)
        fs.writeFileSync(file(stray), 'nonsense')
        fs.rmSync(file(lost))
        expect(await journal.problems()).toEqual([])
        expect(tree).not.toBe('')

        for (const name of [`${ref}:${journalFile(a.id)}`, `${ref}:records`, ref]) {
            const oid = await git(['rev-parse', name])
            const whole = fs.readFileSync(file(oid))
            fs.chmodSync(file(oid), 0o644)
            for (const damaged of [whole.subarray(0, 12), Buffer.from('nonsense'), fs.readFileSync(file(tree))]) {
                fs.writeFileSync(file(oid), damaged)
                expect((await journal.problems()).join('\n')).toContain(oid)
            }
            fs.rmSync(file(oid))
            expect((await journal.problems()).join('\n')).toContain(oid)
            fs.writeFileSync(file(oid), whole)
        }
        expect(await journal.problems()).toEqual([])
    })

    test('problems() reports a hook file', async () => {
        fs.mkdirSync(path.join(dir, 'hooks'))
        fs.writeFileSync(path.join(dir, 'hooks', 'post-update'), '')
        expect(await journal.problems()).toEqual([expect.stringContaining('post-update')])
    })

    test('problems() reports what fsck finds', async () => {
        await journal.commit(await journal.head(), meta, records(a))
        const blob = await git(['rev-parse', `main:${journalFile(a.id)}`])
        fs.rmSync(path.join(dir, 'objects', blob.slice(0, 2), blob.slice(2)))
        expect((await journal.problems()).join('\n')).toContain(blob)
    })
})
