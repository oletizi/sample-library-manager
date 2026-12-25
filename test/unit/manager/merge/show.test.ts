import {createHash} from "node:crypto"
import {parseConflict, serializeConflict} from "@/manager/conflict-record"
import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {show} from "@/manager/merge/show"
import {SampleWrites} from "@/manager/merge/types"
import {readWrites} from "@/manager/merge/writes"
import {toLibraryPath} from "@/manager/paths"
import {parseRecord, serializeRecord} from "@/manager/record"
import {C1, C2, C3, HIGH, LOW, MIDDLE, sample} from "./show-fixtures"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'
const V = 'dddddddd-0000-4000-8000-000000000004'
const W = 'eeeeeeee-0000-4000-8000-000000000005'
const badRecord = expect.objectContaining({code: 'BAD_RECORD', details: [S]})

function shown(samples: Record<string, SampleWrites>) {
    const {records, conflicts} = show(new Map(Object.entries(samples)))
    return {records, conflicts, pathOf: (id: string) => records.get(id)?.path}
}

const nameBytes = (name: string) => Buffer.byteLength(name.normalize('NFD'))

describe('what is shown', () => {
    it('shows samples without conflicts as they are, with no entries', () => {
        const {records, conflicts} = shown({[S]: sample({path: 'k.wav'}), [T]: sample({path: 'k.wav', state: 'deleted'})})
        expect(records).toEqual(new Map([
            [S, {id: S, path: 'k.wav', content: LOW, deleted: false}],
            [T, {id: T, path: 'k.wav', content: LOW, deleted: true}],
        ]))
        expect(conflicts.size).toBe(0)
    })

    it('shows a sample edited twice as itself and one copy beside it', () => {
        const {records, conflicts} = show(new Map([[S, sample({path: 'k.wav', content: [[C1, HIGH], [C2, LOW]]})]]))
        expect(records.get(S)).toMatchObject({path: 'k.wav', content: LOW})
        expect(records.get(copyId(S, HIGH.hash)))
            .toMatchObject({path: `k (conflict ${HIGH.hash.slice(0, 8)}).wav`, content: HIGH})
        expect(conflicts.get(copyId(S, HIGH.hash))).toEqual({id: copyId(S, HIGH.hash), copyOf: S})
        expect(conflicts.get(S)).toEqual({id: S, content: [{value: HIGH, change: C1}, {value: LOW, change: C2}]})
        expect(records.size).toBe(2)
    })

    it('makes no copy when both edits gave the same content, but keeps both writes', () => {
        const {records, conflicts} = shown({[S]: sample({path: 'k.wav', content: [[C1, LOW], [C2, LOW]]})})
        expect(records.size).toBe(1)
        expect(conflicts.get(S)?.content).toHaveLength(2)
    })

    it('keeps an edited sample that was deleted elsewhere', () => {
        const {records, conflicts} = shown({
            [S]: sample({path: 'k.wav', state: [[C1, 'deleted'], [C2, 'live']]}),
            [T]: sample({path: 't.wav', content: [[C1, LOW], [C2, HIGH]], state: [[C1, 'deleted'], [C2, 'deleted']]}),
        })
        expect(records.get(S)?.deleted).toBe(false)
        expect(conflicts.get(S)).toEqual(
            {id: S, state: [{value: 'deleted', change: C1}, {value: 'live', change: C2}]})
        // Deleted on both sides: no copies either.
        expect(records.get(T)).toMatchObject({deleted: true, content: LOW})
        expect(records.size).toBe(2)
    })

    it('shows one of two destinations and keeps the other in the entry', () => {
        const {records, conflicts} = shown({[S]: sample({path: [[C1, 'z.wav'], [C2, 'b.wav']]})})
        expect(records).toEqual(new Map([[S, {id: S, path: 'b.wav', content: LOW, deleted: false}]]))
        expect(conflicts).toEqual(new Map(
            [[S, {id: S, path: [{value: 'z.wav', change: C1}, {value: 'b.wav', change: C2}]}]]))
    })

    it.each([['kick.wav', 'kick.wav'], ['kick.wav', 'KICK.wav'], ['É.wav', 'é.wav']])(
        'gives a contested name to the lowest ID and renames the other: %s and %s', (first, second) => {
            const {records, conflicts, pathOf} = shown(
                {[T]: sample({path: second, content: HIGH}), [S]: sample({path: first})})
            const stem = second.slice(0, -4)
            expect(pathOf(S)).toBe(first)
            expect(pathOf(T)).toBe(`${stem} (conflict bbbbbbbb).wav`)
            expect(records.get(T)?.deleted).toBe(false)
            expect(conflicts).toEqual(new Map([[T, {id: T, path: [{value: second, change: null}]}]]))
        })

    it('gives a contested name to a real sample before a copy, whatever their IDs', () => {
        const name = `k (conflict ${HIGH.hash.slice(0, 8)}).wav`
        const copy = copyId(S, HIGH.hash)
        const last = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
        const {pathOf, conflicts} = shown({
            [S]: sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]}), [last]: sample({path: name, content: MIDDLE}),
        })
        expect(copy < last).toBe(true)
        expect(pathOf(last)).toBe(name)
        expect(pathOf(copy)).toBe(conflictName(name, copy.slice(0, 8)))
        expect(conflicts.get(copy)).toEqual({id: copy, copyOf: S})
    })

    it('gives a name that several copies want to the lowest ID, and renames the others even with the same content', () => {
        const edited = sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]})
        const samples = [S, T, U, V]
        const {records, pathOf} = shown(Object.fromEntries(samples.map(id => [id, edited])))
        const name = `k (conflict ${HIGH.hash.slice(0, 8)}).wav`
        const [first, ...others] = samples.map(id => copyId(id, HIGH.hash)).sort()
        expect(pathOf(first)).toBe(name)
        for (const id of others) {
            expect(records.get(id)).toEqual(
                {id, path: conflictName(name, id.slice(0, 8)), content: HIGH, deleted: false})
        }
    })

    it('shows two identical samples at one path as one, with a pointer', () => {
        const {records, conflicts} = shown({[S]: sample({path: 'k.wav'}), [T]: sample({path: 'K.wav'})})
        expect(records.get(S)?.deleted).toBe(false)
        expect(records.get(T)).toEqual({id: T, path: 'K.wav', content: LOW, deleted: true})
        expect(conflicts).toEqual(new Map([[T, {id: T, sameAs: S, state: [{value: 'live', change: null}]}]]))
    })

    it('renames a file where others need a folder, never the folder', () => {
        const {pathOf, conflicts} = shown({
            [S]: sample({path: 'Drums'}), [T]: sample({path: 'drums/a.wav/x'}), [U]: sample({path: 'DRUMS/A.wav'}),
        })
        expect(pathOf(S)).toBe('Drums (conflict aaaaaaaa)')
        expect(pathOf(T)).toBe('drums/a.wav/x')
        expect(pathOf(U)).toBe('DRUMS/A (conflict cccccccc).wav')
        expect([...conflicts.keys()].sort()).toEqual([S, U])
    })

    it('does not need a folder for a deleted sample', () => {
        const {pathOf} = shown({[S]: sample({path: 'Drums'}), [T]: sample({path: 'Drums/a.wav', state: 'deleted'})})
        expect(pathOf(S)).toBe('Drums')
    })
})

describe('names of conflicts', () => {
    it('uses the full ID when the short name is taken', () => {
        const first = 'bbbbbbbb-0000-4000-8000-000000000001'
        const {pathOf} = shown({
            [S]: sample({path: 'k.wav'}), [first]: sample({path: 'k.wav', content: MIDDLE}),
            [T]: sample({path: 'k.wav', content: HIGH}),
        })
        expect(pathOf(first)).toBe('k (conflict bbbbbbbb).wav')
        expect(pathOf(T)).toBe(`k (conflict ${T}).wav`)
    })

    it('takes a name that differs from a wanted one only in case or accents as taken', () => {
        const base = {[S]: sample({path: 'Café.wav'}), [T]: sample({path: 'Café.wav', content: HIGH})}
        const taken = (tag: string) => sample({path: `CAFÉ (CONFLICT ${tag.toUpperCase()}).WAV`, content: MIDDLE})
        const short = {...base, [U]: taken('bbbbbbbb')}
        expect(shown(short).pathOf(T)).toBe(`Café (conflict ${T}).wav`)
        const full = {...short, [V]: taken(T)}
        expect(shown(full).pathOf(T)).toBe(`Café (conflict ${T}-1).wav`)
        expect(shown({...full, [W]: taken(`${T}-1`)}).pathOf(T)).toBe(`Café (conflict ${T}-2).wav`)
    })

    it('takes a name that others need as a folder as taken', () => {
        const base = {[S]: sample({path: 'k'}), [T]: sample({path: 'k', content: HIGH})}
        const short = {...base, [U]: sample({path: 'K (CONFLICT BBBBBBBB)/x.wav'})}
        expect(shown(short).pathOf(T)).toBe(`k (conflict ${T})`)
        expect(shown({...short, [V]: sample({path: `K (conflict ${T})/x.wav`})}).pathOf(T)).toBe(`k (conflict ${T}-1)`)
    })

    it('takes a name that a copy wants as taken for a sample whose ID begins with the digits of that content', () => {
        const low = '11111111-0000-4000-8000-000000000001'
        const alike = `${HIGH.hash.slice(0, 8)}-0000-4000-8000-000000000002`
        const {pathOf} = shown({
            [low]: sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]}),
            [alike]: sample({path: 'k.wav', content: MIDDLE}),
        })
        expect(pathOf(low)).toBe('k.wav')
        expect(pathOf(copyId(low, HIGH.hash))).toBe(`k (conflict ${HIGH.hash.slice(0, 8)}).wav`)
        expect(pathOf(alike)).toBe(`k (conflict ${alike}).wav`)
    })

    it('lays out the ID of a copy as a UUID', () => {
        const digits = createHash('sha256').update(`${S}\n${HIGH.hash}`).digest('hex')
        expect(copyId(S, HIGH.hash).replace(/-/g, '')).toBe(digits.slice(0, 32))
        expect(copyId(S, HIGH.hash)).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    })

    it.each([
        ['a.b/k.wav', 'a.b/k (conflict 1a2b3c4d).wav'], ['a.b/k', 'a.b/k (conflict 1a2b3c4d)'],
        ['k.tar.gz', 'k.tar (conflict 1a2b3c4d).gz'], ['a/.hidden', 'a/.hidden (conflict 1a2b3c4d)'],
        ['k.', 'k (conflict 1a2b3c4d).'],
        [`k.${'x'.repeat(15)}`, `k (conflict 1a2b3c4d).${'x'.repeat(15)}`],
        [`k.${'x'.repeat(16)}`, `k.${'x'.repeat(16)} (conflict 1a2b3c4d)`],
        [`k.${'é'.repeat(6)}`, `k.${'é'.repeat(6)} (conflict 1a2b3c4d)`],       // 13 bytes in NFC, 19 in NFD
    ])('puts the tag of %s before the extension, if that is short', (path, expected) =>
        expect(conflictName(path, '1a2b3c4d')).toBe(expected))

    it.each([
        ['255 bytes', `${'a'.repeat(251)}.wav`, `${'a'.repeat(231)} (conflict 1a2b3c4d).wav`],
        ['250 bytes', `${'a'.repeat(246)}.wav`, `${'a'.repeat(231)} (conflict 1a2b3c4d).wav`],
        ['no extension', 'a'.repeat(255), `${'a'.repeat(235)} (conflict 1a2b3c4d)`],
        ['a long extension', `a.${'x'.repeat(253)}`, `a.${'x'.repeat(233)} (conflict 1a2b3c4d)`],
        ['accents', `a${'é'.repeat(83)}.wav`, `a${'é'.repeat(76)} (conflict 1a2b3c4d).wav`],
        ['characters of four bytes', `${'🥁'.repeat(62)}.wav`, `${'🥁'.repeat(57)} (conflict 1a2b3c4d).wav`],
    ])('shortens a 255-byte name, by whole characters, to one that fits: %s', (_, name, expected) => {
        const result = conflictName(`Drums/${name}`, '1a2b3c4d')
        expect(result).toBe(`Drums/${expected}`)
        expect(toLibraryPath(result)).toBe(result)
        expect(nameBytes(expected)).toBeLessThanOrEqual(255)
        const longest = conflictName(name, `${T}-12345`)
        expect(longest).toContain(` (conflict ${T}-12345)`)
        expect(nameBytes(longest)).toBeLessThanOrEqual(255)
    })

    it('does not count the folders, and does not shorten a name that fits', () => {
        const name = `${'d'.repeat(250)}/${'a'.repeat(231)}`
        expect(conflictName(`${name}.wav`, '1a2b3c4d')).toBe(`${name} (conflict 1a2b3c4d).wav`)
    })

    it('finds a free name for long names that become the same when shortened', () => {
        const long = (end: string) => sample({path: `${'a'.repeat(240)}${end}.wav`, content: [[C1, LOW], [C2, HIGH]]})
        const {records} = shown({[S]: long('1'), [T]: long('2')})
        const names = [...records.values()].map(r => r.path)
        expect(new Set(names).size).toBe(4)
        names.forEach(name => expect(nameBytes(name)).toBeLessThanOrEqual(255))
    })
})

describe('copies and real samples', () => {
    const edited = sample({path: 'k.wav', content: [[C1, LOW], [C2, HIGH]]})
    const copy = copyId(S, HIGH.hash)

    it('does not make a copy that is already a real, live sample', () => {
        const {records, conflicts} = shown({[S]: edited, [copy]: sample({path: 'mine.wav', content: HIGH})})
        expect([...records.keys()].sort()).toEqual([S, copy].sort())
        expect(records.get(copy)?.path).toBe('mine.wav')
        expect([...conflicts.keys()]).toEqual([S])
    })

    it('takes a live sample of that ID as the copy even if it holds the content only as a write not shown', () => {
        const {records, conflicts} = shown(
            {[S]: edited, [copy]: sample({path: 'mine.wav', content: [[C1, LOW], [C3, HIGH]]})})
        const own = copyId(copy, HIGH.hash)
        expect([...records.keys()].sort()).toEqual([S, copy, own].sort())
        expect(records.get(copy)).toEqual({id: copy, path: 'mine.wav', content: LOW, deleted: false})
        // The content is beside the sample that counts as the copy, not beside the original.
        expect(records.get(own)).toMatchObject({path: `mine (conflict ${HIGH.hash.slice(0, 8)}).wav`, content: HIGH})
        expect(conflicts.get(own)).toEqual({id: own, copyOf: copy})
    })

    it.each([
        ['deleted', sample({path: 'mine.wav', content: HIGH, state: 'deleted'})],
        ['edited', sample({path: 'mine.wav', content: MIDDLE})],
    ])('derives another ID when the real sample of that ID was deleted or edited: %s', (_, real) => {
        const again = copyId(copy, HIGH.hash)
        const {records, conflicts} = shown({[S]: edited, [copy]: real})
        expect(records.get(again)).toEqual(
            {id: again, path: `k (conflict ${HIGH.hash.slice(0, 8)}).wav`, content: HIGH, deleted: false})
        expect(conflicts.get(again)).toEqual({id: again, copyOf: S})
        expect(records.get(copy)?.path).toBe('mine.wav')
        const thrice = copyId(again, HIGH.hash)
        expect(shown({[S]: edited, [copy]: real, [again]: real}).conflicts.get(thrice)).toEqual({id: thrice, copyOf: S})
    })

    it('drops a copy when a later edit has replaced its content', () => {
        const before = show(new Map([[S, edited]]))
        const writes = readWrites(before)
        expect([...writes.keys()]).toEqual([S])
        const {records, conflicts} = shown({[S]: {...edited, content: [{value: MIDDLE, change: C3}]}})
        expect(records).toEqual(new Map([[S, {id: S, path: 'k.wav', content: MIDDLE, deleted: false}]]))
        expect(conflicts.size).toBe(0)
    })
})

describe('what cannot be shown or read', () => {
    it.each<[string, Partial<SampleWrites>]>([
        ['no writes of a field', {path: []}],
        ['a write without its change among several',
            {path: [{value: 'a.wav', change: null}, {value: 'b.wav', change: C1}]}],
        ['the same change twice', {path: [{value: 'a.wav', change: C1}, {value: 'b.wav', change: C1}]}],
    ])('refuses %s', (_, wrong) =>
        expect(() => show(new Map([[S, {...sample({path: 'a.wav'}), ...wrong}]]))).toThrow(badRecord))

    it('refuses an entry of a sample that has no record', () =>
        expect(() => readWrites({records: new Map(), conflicts: new Map([[S, {id: S, copyOf: T}]])}))
            .toThrow(badRecord))

    it('refuses a copy of a sample that has no record, whose content would be lost', () => {
        const record = {id: S, path: 'k.wav', content: LOW, deleted: false}
        expect(() => readWrites({records: new Map([[S, record]]), conflicts: new Map([[S, {id: S, copyOf: T}]])}))
            .toThrow(badRecord)
    })
})

it('gives records and entries that the journal accepts', () => {
    const {records, conflicts} = shown({
        [S]: sample({path: [[C3, 'k.wav'], [C1, 'z.wav']], content: [[C2, HIGH], [C1, LOW]]}), [T]: sample({path: 'K.wav'}),
    })
    records.forEach(r => expect(parseRecord(r.id, serializeRecord(r))).toEqual(r))
    conflicts.forEach(c => expect(parseConflict(c.id, serializeConflict(c))).toEqual(c))
})
