import {conflictFile, parseConflict, serializeConflict} from "@/manager/conflict-record"
import {ConflictEntry} from "@/manager/merge/types"

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const THIRD = '9b2d1c04-3f57-4c1e-8a66-5d0e7f3b2a18'
const C1 = '1'.repeat(40)
const C2 = '2'.repeat(40)
const C3 = '3'.repeat(40)
const H1 = 'a'.repeat(64)
const H2 = 'b'.repeat(64)
const HEAD = 'sample-conflict 1\n'
const badRecord = expect.objectContaining({code: 'BAD_RECORD', details: [ID]})

const TEXT = HEAD
    + `path ${C1} Drums/kick.wav\npath ${C2} Kicks/kick.wav\n`
    + `content ${C1} ${H1} 10\ncontent ${C3} ${H2} 12\n`
const TEXT_WITH_C2_FIRST = `${HEAD}path ${C2} Kicks/kick.wav\npath ${C1} Drums/kick.wav\n`
const TEXT_WITH_C1_TWICE = `${HEAD}path ${C1} Drums/kick.wav\npath ${C1} Kicks/kick.wav\n`
const TEXT_WITH_DASH_AMONG_TWO = `${HEAD}path - Drums/kick.wav\npath ${C1} Kicks/kick.wav\n`

const FULL: ConflictEntry = {
    id: ID, copyOf: OTHER, sameAs: THIRD,
    path: [{value: 'Drums/a b.wav', change: C1}, {value: 'Drums/a b.wav', change: C2}],
    content: [{value: {hash: H1, size: 0}, change: null}],
    state: [{value: 'live', change: C1}, {value: 'deleted', change: 'c'.repeat(64)}],
}
const FULL_TEXT = `${HEAD}copy-of ${OTHER}\nsame-as ${THIRD}\npath ${C1} Drums/a b.wav\npath ${C2} Drums/a b.wav\n`
    + `content - ${H1} 0\nstate ${C1} live\nstate ${'c'.repeat(64)} deleted\n`

it('has one exact text form', () => {
    const entry = parseConflict(ID, TEXT)
    expect(serializeConflict(entry)).toBe(TEXT)
    expect(entry.path?.map(w => w.value)).toEqual(['Drums/kick.wav', 'Kicks/kick.wav'])
})

it('writes a lone write with - for its change', () => {
    expect(serializeConflict({id: ID, path: [{value: 'a.wav', change: null}]})).toBe('sample-conflict 1\npath - a.wav\n')
})

it('keeps every part of an entry, in one order', () => {
    expect(serializeConflict(FULL)).toBe(FULL_TEXT)
    expect(parseConflict(ID, FULL_TEXT)).toEqual(FULL)
})

it('leaves out what an entry does not have', () => {
    expect(parseConflict(ID, `${HEAD}copy-of ${OTHER}\n`)).toStrictEqual({id: ID, copyOf: OTHER})
    expect(serializeConflict({id: ID, copyOf: OTHER, path: undefined})).toBe(`${HEAD}copy-of ${OTHER}\n`)
})

it.each([
    ['writes out of order', TEXT_WITH_C2_FIRST], ['the same change twice', TEXT_WITH_C1_TWICE],
    ['- among several', TEXT_WITH_DASH_AMONG_TWO], ['a path that is not a library path', 'sample-conflict 1\npath - ../a\n'],
    ['no lines', 'sample-conflict 1\n'], ['another version', 'sample-conflict 2\npath - a.wav\n'],
    ['a lone write that names its change', `${HEAD}path ${C1} a.wav\n`],
    ['- twice', `${HEAD}path - a.wav\npath - b.wav\n`],
    ['an empty text', ''],
    ['no line break at the end', TEXT.slice(0, -1)],
    ['an empty line at the end', `${TEXT}\n`],
    ['a byte order mark', `\ufeff${TEXT}`],
    ['line breaks of Windows', TEXT.replace(/\n/g, '\r\n')],
    ['an unknown line', `${HEAD}note - x\n`],
    ['fields out of order', `${HEAD}state - live\npath - a.wav\n`],
    ['one field in two places', `${HEAD}path ${C1} a.wav\nstate - live\npath ${C2} b.wav\n`],
    ['same-as before copy-of', `${HEAD}same-as ${THIRD}\ncopy-of ${OTHER}\n`],
    ['copy-of twice', `${HEAD}copy-of ${OTHER}\ncopy-of ${THIRD}\n`],
    ['a copy of itself', `${HEAD}copy-of ${ID}\n`],
    ['a sample that is the same as itself', `${HEAD}same-as ${ID}\n`],
    ['an ID in capitals', `${HEAD}copy-of ${OTHER.toUpperCase()}\n`],
    ['a shortened change ID', `${HEAD}path ${C1.slice(1)} a.wav\npath ${C2} b.wav\n`],
    ['a path that is not NFC', `${HEAD}path - Cafe\u0301.wav\n`],
    ['no path', `${HEAD}path - \n`],
    ['a short hash', `${HEAD}content - ${H1.slice(1)} 10\n`],
    ['a size with a leading zero', `${HEAD}content - ${H1} 010\n`],
    ['a size that is too large', `${HEAD}content - ${H1} 9007199254740992\n`],
    ['no size', `${HEAD}content - ${H1}\n`],
    ['an unknown state', `${HEAD}state - gone\n`],
])('refuses %s', (_, text) => expect(() => parseConflict(ID, text)).toThrow(badRecord))

it.each(['', ID.toUpperCase(), '../../etc'])('refuses the id %j', id => {
    const refused = expect.objectContaining({code: 'BAD_RECORD', details: [id]})
    expect(() => parseConflict(id, TEXT)).toThrow(refused)
    expect(() => serializeConflict({...FULL, id})).toThrow(refused)
})

const lone = (value: string) => [{value, change: null}]

it.each<[string, Omit<ConflictEntry, 'id'>]>([
    ['nothing', {}],
    ['a field without writes', {copyOf: OTHER, path: []}],
    ['writes out of order', {path: [{value: 'a.wav', change: C2}, {value: 'b.wav', change: C1}]}],
    ['the same change twice', {path: [{value: 'a.wav', change: C1}, {value: 'b.wav', change: C1}]}],
    ['no change among several', {path: [{value: 'a.wav', change: null}, {value: 'b.wav', change: C1}]}],
    ['a lone write that names its change', {path: [{value: 'a.wav', change: C1}]}],
    ['a path that holds another line', {path: lone('a.wav\nstate - live')}],
    ['a path that is not NFC', {path: lone('Cafe\u0301.wav')}],
    ['an ID that holds another line', {copyOf: `${OTHER}\nsame-as ${THIRD}`}],
    ['its own ID as copy-of', {copyOf: ID}],
    ['its own ID as same-as', {copyOf: OTHER, sameAs: ID}],
    ['a hash that holds the size', {content: [{value: {hash: `${H1} 1\ncontent - ${H1}`, size: 1}, change: null}]}],
    ['a size that is no whole number', {content: [{value: {hash: H1, size: 1.5}, change: null}]}],
    ['a negative zero as size', {content: [{value: {hash: H1, size: -0}, change: null}]}],
    ['a change ID that is -', {path: [{value: 'a.wav', change: '-'}]}],
])('does not write an entry with %s', (_, entry) =>
    expect(() => serializeConflict({id: ID, ...entry})).toThrow(badRecord))

it('files an entry under the first two pairs of its id', () => {
    expect(conflictFile(ID)).toBe(`conflicts/0f/8f/${ID}`)
})
