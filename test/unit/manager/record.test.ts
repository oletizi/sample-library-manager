import {journalFile, parseRecord, serializeRecord} from "@/manager/record"
import {SampleRecord} from "@/manager/types"

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const record: SampleRecord = {
    id: ID,
    path: 'Drums/k 1.wav',
    content: {hash: 'a'.repeat(64), size: 12},
    deleted: false,
}
const text = `sample-record 1\n\n\n\npath Drums/k 1.wav\n\n\n\ncontent ${'a'.repeat(64)} 12\n\n\n\nstate live\n`
const badRecord = expect.objectContaining({code: 'BAD_RECORD'})

test('has one exact form', () => {
    expect(serializeRecord(record)).toBe(text)
    expect(parseRecord(ID, text)).toEqual(record)
})

test('round-trips a deleted, empty file', () => {
    const deleted = {...record, content: {hash: 'b'.repeat(64), size: 0}, deleted: true}
    expect(parseRecord(ID, serializeRecord(deleted))).toEqual(deleted)
})

test.each([
    ['sample-record 1', 'sample-record 2'], ['state live\n', 'state live'], ['state live\n', 'state live\nx\n'],
    ['a'.repeat(64), 'A'.repeat(64)], [' 12\n', ' 012\n'], ['state live', 'state gone'], ['path Drums', 'path ../Drums'],
    [' 12\n', ' 9007199254740992\n'], [' 12\n', ' -1\n'], ['a'.repeat(64), 'a'.repeat(63)],
    ['path Drums', 'path Cafe\u0301'], ['path Drums', 'path .DS_Store'], ['\n\n\n\npath', '\n\n\npath'],
    ['path Drums', `path ${'x'.repeat(256)}`], ['path Drums', `path ${'\u00e9'.repeat(86)}`],
    ['state live\n', 'state live\n\n'], ['sample-record 1', '\ufeffsample-record 1'],
])('refuses a record with %j changed to %j', (from, to) =>
    expect(() => parseRecord(ID, text.replace(from, to))).toThrow(badRecord))

test.each(['', ID.toUpperCase(), `${ID}x`, '../../etc'])('refuses the id %j', id =>
    expect(() => parseRecord(id, text)).toThrow(badRecord))

test('files a record under the first two pairs of its id', () => {
    expect(journalFile(ID)).toBe(`records/0f/8f/${ID}`)
})
