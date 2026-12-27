/** What format 2 of the journal adds: conflict entries and changes with two parents. */
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {createJournal, GitJournal, openJournal} from "@/manager/journal/git-journal"
import {ConflictEntry} from "@/manager/merge/types"
import {CommandRunner} from "@/manager/process"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeMeta, SampleRecord} from "@/manager/types"
import {createJournalLab} from "./journal-lab"
import {createLibraryLab, LibraryLab, runner} from "./library-lab"

const MACHINE = {id: '00000000-0000-4000-8000-000000000001', name: 'test machine'}
const META: ChangeMeta = {version: 1, kind: 'add', machine: MACHINE.id, summary: 'add samples'}
const MERGE: ChangeMeta = {...META, kind: 'merge', summary: 'merge', from: 'another'}
/** Must tell what it settled. */
const RESOLVE: ChangeMeta = {...META, kind: 'resolve', settled: [{kind: 'same-sample', path: 'x.wav'}]}
const NONE: ReadonlyMap<string, ConflictEntry> = new Map()
const now = () => new Date()

function record(file: string, digit: string): SampleRecord {
    return {id: randomUUID(), path: file, content: {hash: digit.repeat(64), size: 10}, deleted: false}
}

const A = record('drums/a.wav', 'a')
const B = record('drums/b.wav', 'b')
const COPY = record('drums/a (conflict cccccccc).wav', 'c')
const ENTRY: ConflictEntry = {
    id: A.id, path: [{value: 'a.wav', change: '1'.repeat(40)}, {value: 'b.wav', change: '2'.repeat(40)}],
}

let lab: LibraryLab
let dir: string
let journal: GitJournal
let head: string

beforeEach(async () => {
    lab = createLibraryLab()
    dir = path.join(lab.root, 'journal.git')
    journal = await createJournal(runner, dir, MACHINE, now)
    head = await journal.head()
})

afterEach(() => lab.cleanUp())

async function git(args: string[], input?: string, at = dir): Promise<string> {
    return (await runner.run('git', [`--git-dir=${at}`, ...args], input === undefined ? {} : {input: [input]}))
        .toString().trim()
}

/** Commits to main without the journal's checks; null removes a file. */
async function commitRaw(files: Record<string, string | null>, at = dir): Promise<void> {
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`
    const from = await git(['rev-parse', 'main'], undefined, at)
    await git(['fast-import', '--quiet'], `commit refs/heads/main\ncommitter x <x@machine.invalid> 0 +0000\n`
        + `${data(`raw\n\n${JSON.stringify(META)}\n`)}from ${from}\n`
        + Object.entries(files).map(([name, text]) =>
            text === null ? `D ${name}\n` : `M 100644 inline ${name}\n${data(text)}`).join(''), at)
}

/** Has a copy of the journal record a sample, and fetches that change without moving our branch. */
async function changeElsewhere(added: SampleRecord): Promise<string> {
    const other = path.join(lab.root, 'other.git')
    fs.cpSync(dir, other, {recursive: true})
    const theirs = await openJournal(runner, other, {...MACHINE, name: 'other machine'}, now)
    const change = await theirs.commit(await theirs.head(), META, {records: [added], conflicts: NONE})
    await git(['fetch', '--quiet', other, 'main:refs/machines/other'])
    return change
}

async function expectUntouched(expected: string): Promise<void> {
    expect(await journal.head()).toBe(expected)
    expect(await git(['for-each-ref', 'refs/tmp'])).toBe('')
}

describe('conflict entries', () => {
    it('keeps conflict entries beside the records, and removes them', async () => {
        const renamed: ConflictEntry = {id: A.id, path: [{value: 'drums/wanted.wav', change: null}]}
        const one = await journal.commit(head, META, {records: [A], conflicts: new Map([[A.id, renamed]])})
        expect(await journal.conflicts()).toEqual(new Map([[A.id, renamed]]))
        const two = await journal.commit(one, RESOLVE, {records: [], conflicts: new Map([[A.id, null]])})
        expect((await journal.conflicts()).size).toBe(0)
        expect(await journal.conflicts(one)).toEqual(new Map([[A.id, renamed]]))
        expect(await journal.records()).toEqual(new Map([[A.id, A]]))
        expect(await journal.deltas(two)).toEqual([])
        expect((await journal.changes())[0].kind).toBe('resolve')
        expect(await journal.problems()).toEqual([])
    })

    it.each<[string, ReadonlyMap<string, ConflictEntry | null>]>([
        ['an entry under the ID of another sample', new Map([[B.id, ENTRY]])],
        ['an entry that says nothing', new Map([[A.id, {id: A.id}]])],
        ['a bad ID to remove', new Map([['x\nD format', null]])],
    ])('writes nothing when given %s', async (_, conflicts) => {
        await expect(journal.commit(head, META, {records: [A], conflicts})).rejects.toMatchObject({code: 'BAD_RECORD'})
        await expectUntouched(head)
    })

    it.each([
        ['text that is not an entry', conflictFile(A.id), 'nonsense\n'],
        ['an entry filed in the wrong folder', `conflicts/zz/zz/${A.id}`, serializeConflict(ENTRY)],
    ])('%s is BAD_RECORD, and problems() reports it, also after a repair', async (_, file, text) => {
        await commitRaw({[file]: text})
        await expect(journal.conflicts()).rejects.toMatchObject({code: 'BAD_RECORD', details: [A.id]})
        expect((await journal.problems()).join('\n')).toContain(A.id)
        await commitRaw({[file]: null})
        expect((await journal.conflicts()).size).toBe(0)
        expect((await journal.problems()).join('\n')).toContain(A.id)
    })
})

describe('merges', () => {
    let ours: string
    let theirs: string

    beforeEach(async () => {
        theirs = await changeElsewhere(B)
        ours = await journal.commit(head, META, {records: [A, COPY], conflicts: NONE})
    })

    it('records a merge with both parents, ours first', async () => {
        const merge = await journal.commit(ours, MERGE, {records: [B], conflicts: new Map()}, theirs)
        const changes = await journal.changes()
        expect(changes[0]).toMatchObject({id: merge, kind: 'merge', parents: [ours, theirs]})
        expect(changes.map(({id}) => id).sort()).toEqual([merge, ours, theirs, head].sort())
        expect((await journal.deltas(merge)).map(d => d.after)).toEqual([B])   // against ours
        expect(await journal.records()).toEqual(new Map([A, B, COPY].map(r => [r.id, r])))
        expect(await journal.records(theirs)).toEqual(new Map([[B.id, B]]))
        expect(await journal.problems()).toEqual([])
    })

    it('refuses to drop a record in an ordinary change', async () => {
        await expect(journal.commit(ours, META, {records: [B], conflicts: NONE, dropped: [COPY.id]}))
            .rejects.toMatchObject({code: 'BAD_RECORD', details: [COPY.id]})
        await expectUntouched(ours)
    })

    it('writes nothing when the kind and the parents do not agree on whether it is a merge', async () => {
        const changed = {records: [B], conflicts: NONE}
        await expect(journal.commit(ours, MERGE, changed)).rejects.toMatchObject({code: 'BAD_RECORD'})
        for (const meta of [META, RESOLVE]) {
            await expect(journal.commit(ours, meta, changed, theirs))
                .rejects.toMatchObject({code: 'BAD_RECORD', details: [meta.kind]})
        }
        await expectUntouched(ours)
    })

    it('refuses to read a change that removes a record without being a merge', async () => {
        await commitRaw({[journalFile(COPY.id)]: null})
        await expect(journal.deltas(await journal.head())).rejects.toMatchObject({code: 'BAD_RECORD', details: [COPY.id]})
    })

    it.each([
        ['also recorded', [B.id]], ['named twice', [COPY.id, COPY.id]], ['no ID', ['x\nD format']],
    ])('writes nothing when a dropped record is %s', async (_, dropped) => {
        await expect(journal.commit(ours, MERGE, {records: [B], conflicts: NONE, dropped}, theirs))
            .rejects.toMatchObject({code: 'BAD_RECORD'})
        await expectUntouched(ours)
    })

    it('does not merge into a head that has moved, before or while it commits', async () => {
        const merged = {records: [B], conflicts: NONE}
        await expect(journal.commit(head, MERGE, merged, theirs)).rejects.toMatchObject({code: 'STALE_PLAN'})
        let next = ''
        const racing: CommandRunner = {
            async run(command, args, options) {
                if (next === '' && args.includes('fast-import')) {
                    next = await journal.commit(ours, META, {records: [{...A, deleted: true}], conflicts: NONE})
                }
                return runner.run(command, args, options)
            },
        }
        await expect((await openJournal(racing, dir, MACHINE, now)).commit(ours, MERGE, merged, theirs))
            .rejects.toMatchObject({code: 'STALE_PLAN'})
        await expectUntouched(next)
    })

    it('refuses to merge with what is not the full ID of a change it has', async () => {
        const tree = await git(['rev-parse', 'main^{tree}'])
        for (const other of ['1'.repeat(40), tree, 'refs/machines/other', theirs.slice(0, 12), `${theirs}\nD format`]) {
            await expect(journal.commit(ours, MERGE, {records: [B], conflicts: NONE}, other))
                .rejects.toMatchObject({code: 'NOT_FOUND'})
        }
        await expectUntouched(ours)
    })
})

it('removes the record of a copy that a merge drops, and gives it as a delta with no after', async () => {
    const journals = await createJournalLab()
    try {
        const start = await journals.station('start')
        await start.change(A)
        const [one, two] = [await journals.station('one', start), await journals.station('two', start)]
        await one.change({...A, content: {hash: 'c'.repeat(64), size: 10}})
        await two.change({...A, content: {hash: 'b'.repeat(64), size: 10}})
        await one.pull(two)
        const copy = [...(await one.shown()).records.values()].find(({id}) => id !== A.id)
        // Its next version replaces the one that it had, so the two now differ in another way.
        await two.change({...A, content: {hash: 'd'.repeat(64), size: 10}})
        const {head: merge} = await one.pull(two)
        const deltas = await one.journal.deltas(merge)
        expect(copy).toMatchObject({content: {hash: 'c'.repeat(64)}})
        expect(deltas.filter(({after}) => after === null)).toEqual([{before: copy, after: null}])
        expect([...(await one.shown()).records.values()].map(({content}) => content.hash[0]).sort()).toEqual(['c', 'd'])
        expect((await one.journal.contents()).has('b'.repeat(64))).toBe(true)
        expect(await one.journal.problems()).toEqual([])
    } finally {
        journals.cleanUp()
    }
})

/** Every file with its content and time of change. */
function everything(): string[] {
    return fs.readdirSync(lab.root, {recursive: true, encoding: 'utf8'}).sort().map(name => {
        const file = path.join(lab.root, name)
        const stat = fs.lstatSync(file)
        return `${name} ${stat.mtimeMs} ${stat.isFile() ? fs.readFileSync(file, 'base64') : ''}`
    })
}

it('refuses a journal of format 1, says why, and alters no file in it or in the sample folder', async () => {
    await lab.init({'Drums/kick.wav': 'kick'})
    const formatOneJournal = path.join(lab.data, 'journal')
    await commitRaw({format: '1\n', [journalFile(A.id)]: serializeRecord(A)}, formatOneJournal)
    const before = everything()
    const refused = {code: 'BAD_RECORD', message: expect.stringContaining('made by an earlier version')}
    await expect(openJournal(runner, formatOneJournal, MACHINE, now)).rejects.toMatchObject(refused)
    await expect(lab.open()).rejects.toMatchObject(refused)
    expect(everything()).toEqual(before)
})
