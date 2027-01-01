/** Journals that can be read, but that no sound program makes: what is received from one could lose audio later. */
import fs from "node:fs"
import path from "node:path"
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {onlyHeld} from "@/manager/holding/rules"
import {show} from "@/manager/merge/show"
import {SampleWrites, ShownSamples, Write} from "@/manager/merge/types"
import {readWrites} from "@/manager/merge/writes"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeId, ChangeKind, Content, SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, RawOptions, Station} from "./journal-lab"
import {MALFORMED} from "./malformed"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'

const content = (digit: string): Content => ({hash: digit.repeat(64), size: 10})

function sample(id: SampleId, name: string, digit = '1'): SampleRecord {
    return {id, path: name, content: content(digit), deleted: false}
}

let lab: JournalLab
let ours: Station
let theirs: Station
let a: Station
let b: Station
/** The changes that added S and T, and the one of ours that added U. */
let start: ChangeId
let mine: ChangeId

beforeAll(async () => {
    lab = await createJournalLab()
    const base = await lab.station('base')
    start = await base.change(sample(S, 's.wav'), sample(T, 't.wav'));
    [ours, theirs] = [await lab.station('ours', base), await lab.station('theirs', base)]
    mine = await ours.change(sample(U, 'u.wav'))
    await theirs.change(sample(T, 'moved.wav'))
})

beforeEach(async () => {
    [a, b] = await Promise.all([lab.station('a', ours), lab.station('b', theirs)])
})

afterAll(() => lab.cleanUp())

/** Refused with the same error, whether it is fetched from a folder, fetched over SSH or delivered. */
async function expectRefused(details: unknown, message = ''): Promise<void> {
    const before = await a.refs()
    const error = {code: 'JOURNAL_REFUSED', details, message: expect.stringContaining(message)}
    await expect(a.receive(b)).rejects.toMatchObject(error)
    expect(await a.refs()).toBe(before)
    await expect(a.receiveOverSsh(b)).rejects.toMatchObject(error)
    expect(await a.refs()).toBe(before)
    const ref = await b.deliver(a)
    await expect(a.journal.accept(ref, b.machine.id)).rejects.toMatchObject(error)
    expect(await a.refs()).toBe(before)
}

/** Commits to b, without any check, whatever turns what it shows into this. */
async function commitShown(shown: ShownSamples, options?: RawOptions): Promise<ChangeId> {
    const before = await b.shown()
    const files: Record<string, string | null> = {}
    for (const id of new Set([...before.records.keys(), ...shown.records.keys()])) {
        const [record, entry] = [shown.records.get(id), shown.conflicts.get(id)]
        files[journalFile(id)] = record === undefined ? null : serializeRecord(record)
        if (entry !== undefined || before.conflicts.has(id)) {
            files[conflictFile(id)] = entry === undefined ? null : serializeConflict(entry)
        }
    }
    return b.commitRaw(files, options)
}

/** The same with other writes of one sample, shown as they are to be. */
async function commitWrites(id: SampleId, altered: Partial<SampleWrites>, options?: RawOptions): Promise<ChangeId> {
    const samples = readWrites(await b.shown())
    const old = samples.get(id)
    if (old === undefined) {
        throw new Error(`No sample ${id}`)
    }
    return commitShown(show(samples.set(id, {...old, ...altered})), options)
}

describe('an entry that names a change which did not make the write', () => {
    let edited: ChangeId

    beforeEach(async () => {
        edited = await b.change(sample(S, 's.wav', '2'))
    })

    /** S with the edit that was made, and another version said to be by the given change. */
    const contents = (change: ChangeId, value = content('3')): readonly Write<Content>[] =>
        [{value: content('2'), change: edited}, {value, change}]

    it('a merge', async () => {
        const {head, result} = await b.pull(a)
        expect(result).toBe('merged')
        await commitWrites(S, {content: contents(head)})
        await expectRefused([S], head)
        // Also where it brought just that value from the other side.
        await b.git(['update-ref', 'refs/heads/main', head])
        await commitWrites(U, {content: [{value: content('1'), change: mine}, {value: content('1'), change: head}]})
        await expectRefused([U], head)
    })

    it('the first change of all', async () => {
        const init = (await b.git(['rev-list', '--max-parents=0', 'main']))
        await commitWrites(S, {content: contents(init)})
        await expectRefused([S], init)
    })

    it('a shared change that wrote something else', async () => {
        // It wrote S, but with another content.
        await commitWrites(S, {content: contents(start)})
        await expectRefused([S], start)
    })

    it('a change that wrote another sample, or another field of this one', async () => {
        const moved = await b.git(['rev-parse', `${edited}~1`])
        await commitWrites(S, {content: contents(moved)})
        await expectRefused([S], moved)
        await b.git(['update-ref', 'refs/heads/main', edited])
        const renamed = await b.change(sample(S, 'new.wav', '2'))
        await commitWrites(S, {content: contents(renamed, content('2'))})
        await expectRefused([S], renamed)
    })
})

it('a resolve that also alters a sample is refused, and one that alters none is not', async () => {
    const message = `Settle\n\n${JSON.stringify({
        version: 1, kind: 'resolve', machine: 'x', summary: 'Settle', settled: [{kind: 'same-sample', path: 's.wav'}],
    })}\n`
    const head = await b.journal.head()
    await b.commitRaw({[journalFile(S)]: serializeRecord(sample(S, 'elsewhere.wav'))}, {message})
    await expectRefused([S], 'also alters the record')
    await b.git(['update-ref', 'refs/heads/main', head])
    const sound = await b.commitRaw({}, {message})
    expect(await a.receive(b)).toBe(sound)
})

describe('an ordinary change that has writes which were replaced', () => {
    it('is refused, whether it brings back all of them or one', async () => {
        const c = await lab.station('c', ours)
        const [two, three] = [await b.change(sample(S, 's.wav', '2')), await c.change(sample(S, 's.wav', '3'))]
        await b.pull(c)
        const conflicted = await b.shown()
        const writes = conflicted.conflicts.get(S)?.content ?? []
        expect(writes.map(({change}) => change).sort()).toEqual([two, three].sort())
        await b.settle(S)
        const settled = await b.journal.head()
        expect(await lab.station('d', ours).then(d => d.pull(b))).toMatchObject({head: settled})
        // Every write that it names was made, but the change that settled them came after.
        await commitWrites(S, {content: writes})
        await expectRefused([S], 'several')
        // One of several is replaced by a third edit elsewhere; an ordinary change then has the first two again.
        await b.git(['update-ref', 'refs/heads/main', settled])
        const four = await c.change(sample(S, 's.wav', '4'))
        await b.pull(c)
        expect((await b.shown()).conflicts.get(S)?.content?.map(({change}) => change)).toEqual([four, settled].sort())
        await commitWrites(S, {content: [{value: content('4'), change: four}, {value: content('3'), change: three}]})
        await expectRefused([S], 'several')
    })

    it('is let in if it leaves the writes as they were and alters another field', async () => {
        const c = await lab.station('c', ours)
        await b.change(sample(S, 'one.wav'))
        await c.change(sample(S, 'two.wav'))
        await b.pull(c)
        await b.change(sample(S, 'one.wav', '2'))
        expect((await b.shown()).conflicts.get(S)?.path).toHaveLength(2)
        expect(await a.receive(b)).toBe(await b.journal.head())
    })
})

describe('an ordinary change that gives an entry to a sample which cannot have it', () => {
    it('one that makes a copy of a sample of its own, also after a repair', async () => {
        const c = await lab.station('c', ours)
        await b.change(sample(S, 's.wav', '2'))
        await c.change(sample(S, 's.wav', '3'))
        await b.pull(c)
        const [copy] = [...(await b.shown()).conflicts.values()].filter(({copyOf}) => copyOf === S)
        // The copy becomes a sample, which leaves S as it is: what is shown is right each time.
        const own = await b.commitRaw({[conflictFile(copy.id)]: null})
        expect(await (await lab.station('d', ours)).receive(b)).toBe(own)
        const wrong = await b.commitRaw({[conflictFile(copy.id)]: serializeConflict(copy)})
        await expectRefused([copy.id], `${wrong} has ${copy.id} as a copy`)
        await b.commitRaw({[conflictFile(copy.id)]: null})
        await expectRefused([copy.id], `${wrong} has ${copy.id} as a copy`)
    })

    it('one for a sample without a record, also after a repair', async () => {
        const wrong = await b.commitRaw({[conflictFile(U)]: serializeConflict({id: U, copyOf: S})})
        await b.commitRaw({[conflictFile(U)]: null})
        await expectRefused([U], `${wrong} has a conflict entry but no record`)
    })
})

describe('a folder where the format has none', () => {
    /** The tree with an empty folder put in, which git's own commands leave out. */
    async function treeWith(tree: string | null, [name, ...rest]: readonly string[]): Promise<string> {
        const entries = tree === null ? [] : (await b.git(['ls-tree', tree])).split('\n').filter(line => line !== '')
        const others = entries.filter(line => !line.endsWith(`\t${name}`))
        const old = entries.find(line => line.endsWith(`\t${name}`))?.split(/\s/)
        const inner = rest.length === 0 ? await b.git(['mktree'], '')
            : await treeWith(old?.[1] === 'tree' ? old[2] : null, rest)
        return b.git(['mktree'], [...others, `040000 tree ${inner}\t${name}`].join('\n') + '\n')
    }

    /** Puts one into b in a change of this kind. */
    async function expectFolderRefused(file: string, kind: ChangeKind): Promise<void> {
        const head = await b.journal.head()
        const tree = await treeWith('main^{tree}', file.split('/'))
        const who = ['-c', 'user.name=x', '-c', 'user.email=x@machine.invalid']
        const message = JSON.stringify(b.meta(kind))
        const bad = await b.git([...who, 'commit-tree', tree, '-p', head, '-m', message])
        await b.git(['update-ref', 'refs/heads/main', bad])
        await expectRefused([bad, file])
        const repaired = await b.git([...who, 'commit-tree', `${head}^{tree}`, '-p', bad, '-m', message])
        await b.git(['update-ref', 'refs/heads/main', repaired])
        await expectRefused([bad, file])
    }

    it.each([
        ['beside records', 'hooks'], ['in the place of a new record', journalFile(U)], ['in the place of one we have', journalFile(S)],
        ['in the place of an entry', conflictFile(S)], ['below the records under another name', 'records/zz'],
    ])('%s, also after a repair', (_, file) => expectFolderRefused(file, 'edit'))

    it.each<[string, ChangeKind, boolean]>([
        ['a hold', 'hold', false], ['a release', 'release', false], ['a hold, with rules there before', 'hold', true],
    ])('in the place of its own rules by %s, also after a repair', async (_, kind, hadRules) => {
        if (hadRules) {
            await b.hold(onlyHeld(['Drums']))
        }
        await expectFolderRefused(`holdings/${b.machine.id}`, kind)
    })
})

it('refuses a file mode that git does not use, also after a repair', async () => {
    const tree = await b.git(['rev-parse', 'main^{tree}'])
    await MALFORMED['a file mode that git does not use'](b)
    await expectRefused(expect.anything(), 'badFilemode')
    const repaired = await b.git(['-c', 'user.name=x', '-c', 'user.email=x@machine.invalid', 'commit-tree', tree, '-p', 'main',
        '-m', JSON.stringify(b.meta('edit'))])
    await b.git(['update-ref', 'refs/heads/main', repaired])
    await expectRefused(expect.anything(), 'badFilemode')
    expect(await a.journal.problems()).toEqual([])
})

describe('a head that is not what its writes would show', () => {
    it('two samples at one path', async () => {
        await b.commitRaw({[journalFile(T)]: serializeRecord(sample(T, 'S.wav', '2'))})
        await expectRefused([T], 'shown')
    })

    it('an entry that says nothing new, or a copy of a version that no longer is', async () => {
        const head = await b.journal.head()
        await b.commitRaw({[conflictFile(S)]: serializeConflict({id: S, path: [{value: 's.wav', change: null}]})})
        await expectRefused([S], 'shown')
        await b.git(['update-ref', 'refs/heads/main', head])
        await b.commitRaw({[journalFile(U)]: serializeRecord(sample(U, 'copy.wav')),
            [conflictFile(U)]: serializeConflict({id: U, copyOf: S})})
        await expectRefused([U], 'shown')
    })
})

describe('a source that git would read as something else', () => {
    /** Only a folder is looked at from here. Over SSH, the other machine looks at itself. */
    async function expectRefused(details: unknown, message: string): Promise<void> {
        const before = await a.refs()
        await expect(a.receive(b)).rejects.toMatchObject(
            {code: 'JOURNAL_REFUSED', details, message: expect.stringContaining(message)})
        expect(await a.refs()).toBe(before)
    }

    it('one whose history was cut off', async () => {
        fs.writeFileSync(path.join(b.dir, 'shallow'), `${await b.journal.head()}\n`)
        await expectRefused([b.dir], 'cut off')
    })

    it('one with grafts', async () => {
        fs.mkdirSync(path.join(b.dir, 'info'), {recursive: true})
        fs.writeFileSync(path.join(b.dir, 'info', 'grafts'), `${await b.journal.head()}\n`)
        await expectRefused([b.dir], 'grafts')
    })

    it('one with another repository in it', async () => {
        fs.cpSync(ours.dir, path.join(b.dir, '.git'), {recursive: true})
        await expectRefused([b.dir], '.git')
    })

    it('sends its real history whatever it says is to be replaced', async () => {
        const head = await b.journal.head()
        await b.git(['replace', head, start])
        expect(await a.receive(b)).toBe(head)
        expect((await a.journal.side(head, mine)).own).toEqual(new Set([head]))
    })
})

it('refuses a change with a date that cannot be told', async () => {
    const text = await b.git(['cat-file', 'commit', 'main'])
    const id = await b.git(['hash-object', '-t', 'commit', '-w', '--stdin'],
        `${text.replace(/^(committer .*>) \d+/m, '$1 99999999999999')}\n`)
    await b.git(['update-ref', 'refs/heads/main', id])
    await expectRefused([id], 'metadata')
    await expect(b.journal.changes()).rejects.toMatchObject({code: 'BAD_RECORD', details: [id]})
    expect((await b.journal.problems()).join('\n')).toContain(id)
})

it('reads our own journal as it was recorded, and reports what would have git read it otherwise', async () => {
    const before = await a.shown()
    const oid = await a.git(['rev-parse', `main:${journalFile(S)}`])
    await a.git(['replace', oid, await a.git(['rev-parse', `main:${journalFile(T)}`])])
    expect(await a.shown()).toEqual(before)
    expect(await a.journal.problems()).toEqual([expect.stringContaining(`refs/replace/${oid}`)])
    await a.git(['replace', '-d', oid])
    fs.mkdirSync(path.join(a.dir, 'info'), {recursive: true})
    fs.writeFileSync(path.join(a.dir, 'info', 'grafts'), `${mine} ${start}\n`)
    expect((await a.journal.problems()).join('\n')).toContain('info/grafts')
})
