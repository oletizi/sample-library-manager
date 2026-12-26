import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {FolderEntry, FolderState, loadState, markEdited, markUncertain, saveState} from "@/manager/folder-state"

const ID = '01234567-89ab-cdef-0123-456789abcdef'
const HASH = 'a'.repeat(64)
const COMMIT = 'b'.repeat(40)
const ENTRY: FolderEntry = {id: ID, hash: HASH, size: 12, mtimeMs: 1700000000123.456}

let root: string
let file: string

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'))
    file = path.join(root, 'folder-state')
})

afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
})

function state(paths: readonly string[], applied: string | null = COMMIT): FolderState {
    return {applied, entries: new Map(paths.map(p => [p, ENTRY]))}
}

const header = JSON.stringify({version: 1, applied: COMMIT})

function line(changes: Record<string, unknown> = {}): string {
    return JSON.stringify({path: 'a.wav', ...ENTRY, ...changes})
}

function text(...lines: string[]): string {
    return lines.map(l => `${l}\n`).join('')
}

async function expectBad(content: string | Buffer, lineNumber: number): Promise<void> {
    fs.writeFileSync(file, content)
    await expect(loadState(file)).rejects.toMatchObject({
        code: 'BAD_RECORD', message: expect.stringContaining(`${file} line ${lineNumber}:`),
    })
}

test('no state file is null', async () => {
    expect(await loadState(file)).toBeNull()
})

test('round-trips, with any character but a line break or NUL in a path', async () => {
    const paths = ['a.wav', 'd/quote " back \\ tab \t return \r.wav', 'sep \u2028 \u2029.wav', 'é 🥁.wav', 'end']
    const written = state(paths)
    await saveState(file, written)
    expect(await loadState(file)).toEqual(written)
})

test('round-trips that it is uncertain whose edit a file is, which only an edited one can be', async () => {
    const written: FolderState = {applied: COMMIT, entries: new Map([['a.wav', markUncertain(ENTRY)], ['b.wav', markEdited(ENTRY)]])}
    await saveState(file, written)
    expect(await loadState(file)).toEqual(written)
    await expectBad(text(header, line({uncertain: true}), 'end'), 2)
    await expectBad(text(header, line({...markEdited(ENTRY), uncertain: false}), 'end'), 2)
})

test('round-trips an empty state with nothing applied', async () => {
    await saveState(file, state([], null))
    expect(await loadState(file)).toEqual(state([], null))
})

test('round-trips more entries than one write holds', async () => {
    const written = state(Array.from({length: 10001}, (_, i) => `d/${i}.wav`))
    await saveState(file, written)
    expect(await loadState(file)).toEqual(written)
})

test('replaces the file atomically', async () => {
    await saveState(file, state(['old.wav']))
    const old = fs.readFileSync(file, 'utf8')
    // A second name for the old file: it keeps its content only if the file is not rewritten in place.
    fs.linkSync(file, path.join(root, 'kept'))
    await saveState(file, state(['new.wav']))
    expect(fs.readFileSync(path.join(root, 'kept'), 'utf8')).toBe(old)
    expect(await loadState(file)).toEqual(state(['new.wav']))
    expect(fs.readdirSync(root).sort()).toEqual(['folder-state', 'kept'])
})

test('removes its temporary file when it cannot replace', async () => {
    fs.mkdirSync(path.join(file, 'in-the-way'), {recursive: true})
    await expect(saveState(file, state(['a.wav']))).rejects.toThrow()
    expect(fs.readdirSync(root)).toEqual(['folder-state'])
})

test.each<[string, string, Partial<FolderEntry>]>([
    ['path', '../a.wav', {}],
    ['time', 'b.wav', {mtimeMs: NaN}],
    ['size', 'b.wav', {size: -1}],
])('does not replace the state with a bad %s', async (_name, badPath, changes) => {
    await saveState(file, state(['old.wav']))
    const entries = new Map([['a.wav', ENTRY], [badPath, {...ENTRY, ...changes}]])
    await expect(saveState(file, {applied: COMMIT, entries})).rejects.toMatchObject({code: 'BAD_RECORD'})
    expect(await loadState(file)).toEqual(state(['old.wav']))
    expect(fs.readdirSync(root)).toEqual(['folder-state'])
})

test('a truncated file is refused wherever it is cut', async () => {
    await saveState(file, state(['a.wav', 'b.wav']))
    const whole = fs.readFileSync(file)
    for (let length = 0; length < whole.length; length++) {
        fs.writeFileSync(file, whole.subarray(0, length))
        await expect(loadState(file)).rejects.toMatchObject({code: 'BAD_RECORD'})
    }
})

test('the lines these tests build are accepted', async () => {
    fs.writeFileSync(file, text(header, line(), 'end'))
    expect(await loadState(file)).toEqual(state(['a.wav']))
})

test.each<[string, Record<string, unknown>]>([
    ['a path out of the folder', {path: '../a'}],
    ['a path not in NFC', {path: 'e\u0301.wav'}],
    ['a path with a line break', {path: 'a\nb'}],
    ['no path', {path: undefined}],
    ['a short hash', {hash: 'a'.repeat(63)}],
    ['an upper-case hash', {hash: 'A'.repeat(64)}],
    ['a negative size', {size: -1}],
    ['a fractional size', {size: 1.5}],
    ['an unsafe size', {size: 2 ** 53}],
    ['a size in text', {size: '1'}],
    ['no time', {mtimeMs: null}],
    ['an upper-case id', {id: ID.toUpperCase()}],
    ['an extra field', {more: 1}],
])('refuses %s', async (_name, changes) => {
    await expectBad(text(header, line(changes), 'end'), 2)
})

test('refuses a time that is not finite', async () => {
    await expectBad(text(header, line().replace(/"mtimeMs":[^}]+/, '"mtimeMs":1e999'), 'end'), 2)
})

test.each([
    'nonsense', 'null', '[]', '{"applied":null}', '{"version":2,"applied":null}', '{"version":1}',
    '{"version":1,"applied":"HEAD"}', '{"version":1,"applied":null,"more":1}',
])('refuses the header %j', async bad => {
    await expectBad(text(bad, 'end'), 1)
})

test('refuses a path listed twice', async () => {
    await expectBad(text(header, line(), line(), 'end'), 3)
})

test('refuses a missing end line, and anything after it', async () => {
    await expectBad(text(header, line()), 3)
    await expectBad(text(header, 'end', line()), 3)
    await expectBad(text(header, 'end', ''), 3)
    await expectBad(`${text(header, 'end')}junk`, 3)
    await expectBad(`${text(header)}end`, 2)
})

test('refuses bytes that are not UTF-8 rather than changing a path', async () => {
    const bytes = Buffer.from(text(header, line(), 'end'))
    bytes[bytes.indexOf('a.wav')] = 0xff
    await expectBad(bytes, 2)
})
