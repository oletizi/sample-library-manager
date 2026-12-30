/** What is let in from the journal of another machine, and what is not. */
import fs from "node:fs"
import path from "node:path"
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {FORMAT} from "@/manager/journal/format"
import {mergeHistory} from "@/manager/merge/history-merger"
import {journalFile, serializeRecord} from "@/manager/record"
import {SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, NONE, runner, Station} from "./journal-lab"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'

function sample(id: SampleId, name: string, digit = '1'): SampleRecord {
    return {id, path: name, content: {hash: digit.repeat(64), size: 10}, deleted: false}
}

const text = (id: SampleId) => serializeRecord(sample(id, `${id}.wav`))

let lab: JournalLab
let a: Station
let b: Station

let ours: Station
let theirs: Station

/** Both have S; since then each has made a change of its own. */
beforeAll(async () => {
    lab = await createJournalLab()
    const base = await lab.station('base')
    await base.change(sample(S, 's.wav'));
    [ours, theirs] = [await lab.station('ours', base), await lab.station('theirs', base)]
    await ours.change(sample(U, 'u.wav'))
    await theirs.change(sample(T, 't.wav'))
})

beforeEach(async () => {
    [a, b] = await Promise.all([lab.station('a', ours), lab.station('b', theirs)])
})

afterAll(() => lab.cleanUp())

/**
 * The change is refused, and nothing of ours is altered by that. The same goes for one that is delivered, unless git on
 * the way refuses to bring it.
 */
async function expectRefused(details: unknown = expect.anything(), times = 1, isBrought = true): Promise<void> {
    const before = await a.refs()
    const accept = async () => a.journal.accept(await b.deliver(a), b.machine.id)
    for (let tries = 0; tries < times; tries++) {
        await expect(a.receive(b)).rejects.toMatchObject({code: 'JOURNAL_REFUSED', details})
        expect(await a.refs()).toBe(before)
        await expect(accept()).rejects.toMatchObject(isBrought ? {
            code: 'JOURNAL_REFUSED',
            details: Array.isArray(details) ? details.map(detail => detail === b.dir ? b.machine.id : detail) : details,
        } : {code: 'COMMAND_FAILED'})
        expect(await a.refs()).toBe(before)
    }
    expect(await a.journal.problems()).toEqual([])
}

it('fetches the head to a ref of the machine, and leaves our own history as it is', async () => {
    const mine = await a.journal.head()
    const theirs = await b.journal.head()
    expect(await a.receive(b)).toBe(theirs)
    expect(await a.refs()).toBe(`refs/heads/main ${mine}\nrefs/machines/${b.machine.id} ${theirs}`)
    expect(await a.receive(b)).toBe(theirs)
    const next = await b.change(sample(T, 'moved.wav'))
    expect(await a.receive(b)).toBe(next)
    expect(fs.existsSync(path.join(a.dir, 'FETCH_HEAD'))).toBe(false)
})

it('refuses histories that do not begin with the same change', async () => {
    const other = await createJournalLab()
    try {
        b = await other.station('b')
        await b.change(sample(T, 't.wav'))
        await expectRefused([b.dir])
    } finally {
        other.cleanUp()
    }
})

it('refuses a history that has a second beginning beside ours', async () => {
    const tree = await b.git(['rev-parse', 'main^{tree}'])
    const root = await b.git(['-c', 'user.name=x', '-c', 'user.email=x@machine.invalid', 'commit-tree', tree, '-m',
        JSON.stringify(b.meta('init'))])
    await b.commitRaw({}, {mergedWith: root})
    await expectRefused([b.dir])
})

it('refuses a journal whose head does not contain the one received before', async () => {
    const before = await b.git(['rev-parse', 'main~1'])
    const theirs = await a.receive(b)
    await b.git(['update-ref', 'refs/heads/main', before])
    await expectRefused([b.dir, theirs, 'older'])
    await b.change(sample(T, 'other.wav'))
    await expectRefused([b.dir, theirs, 'older'])
    expect(await a.git(['rev-parse', `refs/machines/${b.machine.id}`])).toBe(theirs)
})

describe('refuses received records, entries or messages that cannot be read', () => {
    const entry = (change: string, id = T) => serializeConflict({
        id, path: [{value: 'a.wav', change}, {value: 'b.wav', change: 'f'.repeat(40)}],
    })

    it.each<[string, Record<string, string | null>, readonly string[]]>([
        ['a record with other text', {[journalFile(T)]: 'nonsense\n'}, [T]],
        ['a record with too long a name', {[journalFile(T)]: serializeRecord(sample(T, `${'x'.repeat(256)}/t.wav`))}, [T]],
        ['a record in the wrong folder', {[`records/00/00/${T}`]: text(T)}, [T]],
        ['a record under no ID', {'records/aa/aa/x': text(T)}, ['x']],
        ['an entry with other text', {[conflictFile(T)]: 'nonsense\n'}, [T]],
        ['an entry in the wrong folder', {[`conflicts/00/00/${T}`]: serializeConflict({id: T, copyOf: S})}, [T]],
        ['an entry with changes that its history lacks', {[conflictFile(T)]: entry('1'.repeat(40))}, [T]],
    ])('%s, also after a repair', async (_, files, details) => {
        await b.commitRaw(files)
        await expectRefused(details, 2)
        // What a later change put right is still in the history, where an undo or a later merge could meet it.
        const [file] = Object.keys(files)
        await b.commitRaw({[file]: file === journalFile(T) ? text(T) : null})
        await expectRefused()
    })

    it.each<[string, Record<string, string>, string]>([
        ['an entry without a record', {[conflictFile(U)]: serializeConflict({id: U, copyOf: S})}, U],
        ['a copy of a sample that has no record', {[conflictFile(T)]: serializeConflict({id: T, copyOf: U})}, T],
    ])('%s', async (_, files, id) => {
        await b.commitRaw(files)
        await expectRefused([id])
    })

    it.each<[string, Record<string, string | null>]>([
        ['another file', {'hooks/post-update': 'x'}],
        ['a later format', {format: '4\n'}],
        ['an earlier format', {format: '2\n'}],
        ['the first format', {format: '1\n'}],
        ['a removed record', {[journalFile(S)]: null}],
    ])('%s', async (_, files) => {
        await b.commitRaw(files)
        await expectRefused()
        if ('format' in files) {
            // Set back, the head is in our format, but the changes between are not.
            await b.commitRaw({format: FORMAT})
            await expectRefused()
        }
    })

    it.each(['1', '2'])('says so if the journal is of the earlier format %s', async format => {
        await b.commitRaw({format: `${format}\n`})
        await expect(a.receive(b)).rejects.toMatchObject(
            {message: expect.stringMatching(new RegExp(`made by an earlier version.*in format ${format},`))})
    })

    it('a record that is a link or can be executed', async () => {
        await b.commitRaw({[journalFile(T)]: text(T)}, {mode: '100755'})
        await expectRefused([T])
        await b.commitRaw({[journalFile(U)]: text(U)}, {mode: '120000'})
        await expectRefused()
    })

    it.each([
        ['no message', ''], ['only a text', 'edit samples\n'], ['bad metadata', '{"version":1,"kind":"edit"}\n'],
        ['a text that looks like what git tells of files', `:100644 100644 ${'1'.repeat(40)} ${'2'.repeat(40)} M\n`],
    ])('%s', async (_, message) => {
        await b.commitRaw({[journalFile(U)]: text(U)}, {message})
        const head = await b.journal.head()
        await expectRefused([head])
        await b.change(sample(T, 'later.wav'))
        await expectRefused([head])
    })

    it('a merge that is not said to be one, and one of a single change', async () => {
        const other = await b.git(['rev-parse', 'main~1'])
        const message = (kind: 'edit' | 'merge') => `x\n\n${JSON.stringify(b.meta(kind))}\n`
        const start = await b.journal.head()
        const single = await b.commitRaw({}, {message: message('merge')})
        await expectRefused([single])
        await b.git(['update-ref', 'refs/heads/main', start])
        const double = await b.commitRaw({}, {message: message('edit'), mergedWith: other})
        await expectRefused([double])
    })

    it('a bad record that only a merge has', async () => {
        const other = await b.git(['rev-parse', 'main~1'])
        await b.commitRaw({[journalFile(T)]: 'nonsense\n'}, {mergedWith: other})
        await b.commitRaw({[journalFile(T)]: text(T)})
        await expectRefused([T])
    })

    it('objects that git finds malformed', async () => {
        const tree = await b.git(['rev-parse', 'main^{tree}'])
        const parent = await b.journal.head()
        const commit = `tree ${tree}\nparent ${parent}\nauthor x 0 +0000\ncommitter x 0 +0000\n\n${JSON.stringify(b.meta('edit'))}\n`
        const id = await b.git(['hash-object', '-t', 'commit', '-w', '--stdin', '--literally'], commit)
        await b.git(['update-ref', 'refs/heads/main', id])
        await expectRefused(undefined, 2, false)
    })

    it('a history with an object missing, or one that is damaged', async () => {
        const oid = await b.git(['rev-parse', `main:${journalFile(T)}`])
        const file = path.join(b.dir, 'objects', oid.slice(0, 2), oid.slice(2))
        // fast-import leaves small imports as single files; if not, the test has to be written anew.
        const whole = fs.readFileSync(file)
        fs.chmodSync(file, 0o644)
        fs.writeFileSync(file, whole.subarray(0, 12))
        await expectRefused(undefined, 1, false)
        fs.rmSync(file)
        await expectRefused(undefined, 1, false)
        fs.writeFileSync(file, whole)
        expect(await a.receive(b)).toBe(await b.journal.head())
    })
})

describe('only what was received with all checks is merged', () => {
    /** Puts b's head into a's store as a plain fetch would, so that git has it, but it was never checked. */
    async function smuggle(ref = 'refs/other/b'): Promise<string> {
        await a.git(['fetch', '--quiet', b.dir, `main:${ref}`])
        return b.journal.head()
    }

    it('neither merges, reads nor moves to a change that git merely has', async () => {
        await b.commitRaw({[journalFile(T)]: 'nonsense\n'})
        const head = await smuggle()
        const mine = await a.journal.head()
        const refused = {code: 'NOT_FOUND'}
        await expect(mergeHistory(a.journal, head, a.meta('merge'))).rejects.toMatchObject(refused)
        await expect(a.journal.moveTo(mine, head)).rejects.toMatchObject(refused)
        await expect(a.journal.side(mine, head)).rejects.toMatchObject(refused)
        await expect(a.journal.side(head, mine)).rejects.toMatchObject(refused)
        await expect(a.journal.contains(mine, head)).rejects.toMatchObject(refused)
        await expect(a.journal.commit(mine, a.meta('merge'), {records: [], conflicts: NONE}, head))
            .rejects.toMatchObject(refused)
        expect(await a.journal.head()).toBe(mine)
    })

    it('checks what git already has like anything else', async () => {
        await b.commitRaw({[journalFile(T)]: 'nonsense\n'})
        await smuggle()
        await expectRefused([T])
    })
})

describe('the folder and the machine are data', () => {
    it('refuses a folder that is not there or has no journal', async () => {
        fs.writeFileSync(path.join(lab.root, 'file'), '')
        for (const from of ['none', 'file', '', 'a\0b', 'x'.repeat(5000)].map(name => path.resolve(lab.root) + '/' + name)) {
            await expect(a.journal.receive({kind: 'folder', folder: from}, 'b')).rejects.toMatchObject({code: 'NO_LIBRARY'})
        }
    })

    it.each(['-b', '--upload-pack=touch marker', 'host:journal', 'ssh:journal', 'ext::sh -c touch% marker', 'a b\n"$(touch marker)'])(
        'takes %j for the name of a folder', async name => {
            const before = process.cwd()
            process.chdir(lab.root)
            try {
                await expect(a.journal.receive({kind: 'folder', folder: name}, 'b')).rejects.toMatchObject({code: 'NO_LIBRARY'})
                fs.cpSync(b.dir, path.join(lab.root, name), {recursive: true})
                expect(await a.journal.receive({kind: 'folder', folder: name}, 'b')).toBe(await b.journal.head())
                expect(fs.readdirSync(lab.root)).not.toContain('marker')
            } finally {
                process.chdir(before)
            }
        })

    it.each(['ssh://host.invalid/journal', 'https://host.invalid/journal.git', 'git@host.invalid:journal',
        'file:///nowhere'])('refuses %j without asking git', async from => {
        const before = await a.refs()
        await expect(a.journal.receive({kind: 'folder', folder: from}, 'b')).rejects.toMatchObject({code: 'NO_LIBRARY'})
        expect(await a.refs()).toBe(before)
    })

    it('refuses a machine whose ID could be more than a part of a ref', async () => {
        const before = await a.refs()
        for (const machine of ['', '-b', '..', 'a/b', 'a.lock', 'a b', 'B', 'é', 'a\nb', 'a\0', '@{1}', '*', 'x'.repeat(65)]) {
            await expect(a.journal.receive({kind: 'folder', folder: b.dir}, machine)).rejects.toMatchObject({code: 'JOURNAL_REFUSED', details: [machine]})
        }
        expect(await a.refs()).toBe(before)
    })

    it('runs nothing that the settings of either journal name', async () => {
        const marker = path.join(lab.root, 'marker')
        const command = `touch ${marker}`
        // The other journal lacks a record, and says where git could get it.
        const oid = await b.git(['rev-parse', `main:${journalFile(T)}`])
        fs.rmSync(path.join(b.dir, 'objects', oid.slice(0, 2), oid.slice(2)))
        for (const [key, value] of [['core.repositoryFormatVersion', '1'], ['extensions.partialClone', 'origin'],
            ['remote.origin.url', `ext::sh -c ${command.replace(/ /g, '% ')}`], ['remote.origin.promisor', 'true'],
            ['protocol.ext.allow', 'always'], ['protocol.allow', 'always'], ['uploadpack.packObjectsHook', command]]) {
            await b.git(['config', key, value])
        }
        await a.git(['config', 'protocol.ext.allow', 'always'])
        for (const {dir} of [a, b]) {
            fs.mkdirSync(path.join(dir, 'hooks'), {recursive: true})
            for (const hook of ['reference-transaction', 'post-update', 'pre-auto-gc']) {
                fs.writeFileSync(path.join(dir, 'hooks', hook), `#!/bin/sh\n${command}\n`, {mode: 0o755})
            }
        }
        await expect(a.receive(b)).rejects.toMatchObject({code: 'JOURNAL_REFUSED'})
        expect(fs.existsSync(marker)).toBe(false)
        // Without our limits, git does run it.
        await runner.run('git', [`--git-dir=${b.dir}`, 'cat-file', '-p', oid]).catch(() => undefined)
        expect(fs.existsSync(marker)).toBe(true)
    })
})
