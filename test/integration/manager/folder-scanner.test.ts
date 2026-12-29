import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {listFolder, locate, scanFolder} from "@/manager/folder-scanner"
import {NOTHING_FOLLOWED} from "@/manager/skipped-files"
import {FolderState, markEdited} from "@/manager/folder-state"
import {LibraryPath} from "@/manager/types"
import {createSampleFolder, record, SampleFolder} from "./sample-folder"

let lab: SampleFolder

beforeEach(() => {
    lab = createSampleFolder()
})

afterEach(() => lab.remove())

const NOTHING = {missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []}

function given(files: Record<LibraryPath, string>): Promise<FolderState> {
    return lab.given(Object.entries(files).map(([name, content], index) => record(index, name, content)), files)
}

test('finds nothing in a folder that is as the state says', async () => {
    const state = await given({'a.wav': 'one', 'Drums/b.wav': 'two'})
    expect(await scanFolder(lab.folder, state)).toEqual(NOTHING)
})

test('finds an edit that changed the size', async () => {
    const state = await given({'a.wav': 'one'})
    lab.editSecretly('a.wav', 'longer')
    expect(await scanFolder(lab.folder, state))
        .toEqual({...NOTHING, edited: [{path: 'a.wav', base: state.entries.get('a.wav')}]})
})

test('a new time with the same content is not an edit', async () => {
    const state = await given({'a.wav': 'one', 'b.wav': 'two'})
    lab.write('a.wav', 'one')
    lab.write('b.wav', 'TWO')
    expect((await scanFolder(lab.folder, state)).edited.map(edit => edit.path)).toEqual(['b.wav'])
})

test('reads no file whose size and time are unchanged, unless asked to', async () => {
    const state = await given({'a.wav': 'one'})
    lab.editSecretly('a.wav', 'two')
    expect(await scanFolder(lab.folder, state)).toEqual(NOTHING)
    expect((await scanFolder(lab.folder, state, {rehashAll: true})).edited.map(edit => edit.path)).toEqual(['a.wav'])
})

test('always reads a file that was marked as edited', async () => {
    const state = await given({'a.wav': 'one'})
    const base = state.entries.get('a.wav')
    if (!base) {
        throw new Error('no entry')
    }
    const marked: FolderState = {...state, entries: new Map([['a.wav', markEdited(base)]])}
    expect(await scanFolder(lab.folder, marked)).toEqual(NOTHING)
    lab.editSecretly('a.wav', 'two')
    expect((await scanFolder(lab.folder, marked)).edited.map(edit => edit.path)).toEqual(['a.wav'])
})

test('finds missing and unknown files', async () => {
    const state = await given({'Drums/a.wav': 'one', 'b.wav': 'two'})
    fs.rmSync(path.join(lab.folder, 'Drums'), {recursive: true})
    lab.write('New/c.wav', 'three')
    expect(await scanFolder(lab.folder, state)).toEqual({...NOTHING, missing: ['Drums/a.wav'], unknown: ['New/c.wav']})
})

test('reports links, sockets and refused names as unsupported, and does not follow links', async () => {
    const state = await given({'a.wav': 'one'})
    fs.mkdirSync(path.join(lab.root, 'elsewhere'))
    fs.writeFileSync(path.join(lab.root, 'elsewhere', 'x.wav'), 'x')
    fs.symlinkSync(path.join(lab.root, 'elsewhere'), path.join(lab.folder, 'linked'))
    fs.symlinkSync('a.wav', path.join(lab.folder, 'link.wav'))
    execFileSync('mkfifo', [path.join(lab.folder, 'pipe')])
    lab.write('line\nbreak.wav', 'x')
    lab.write('odd\nfolder/x.wav', 'x')
    const scan = await scanFolder(lab.folder, state)
    expect([...scan.unsupported].sort()).toEqual(['line\nbreak.wav', 'link.wav', 'linked', 'odd\nfolder', 'pipe'])
    expect(scan).toMatchObject({missing: [], edited: [], unknown: []})
})

test('ignores .DS_Store', async () => {
    const state = await given({'Drums/a.wav': 'one'})
    lab.write('.DS_Store', 'x')
    lab.write('Drums/.DS_Store', 'x')
    expect(await scanFolder(lab.folder, state)).toEqual(NOTHING)
})

test('matches names stored in NFD to NFC paths', async () => {
    const name = 'Café/é.wav'.normalize('NFC')
    const state = await given({[name]: 'one'})
    fs.rmSync(path.join(lab.folder, 'Café'.normalize('NFC')), {recursive: true})
    lab.write(name.normalize('NFD'), 'one')
    lab.write('ü.wav'.normalize('NFD'), 'two')
    expect(await scanFolder(lab.folder, state)).toEqual({...NOTHING, unknown: ['ü.wav'.normalize('NFC')]})
    const listing = await listFolder(lab.folder, NOTHING_FOLLOWED)
    expect(locate(listing.files, [name]).get(name)?.name).toBe(name.normalize('NFD'))
})

test('two names with one NFC form are both unsupported, where the disk allows them', async () => {
    const nfc = 'é.wav'.normalize('NFC')
    lab.write(nfc, 'one')
    lab.write(nfc.normalize('NFD'), 'two')
    const {files, unsupported} = await listFolder(lab.folder, NOTHING_FOLLOWED)
    const both = fs.readdirSync(lab.folder).length === 2
    expect(unsupported).toHaveLength(both ? 2 : 0)
    expect(files).toHaveLength(both ? 0 : 1)
})

test('matches a folder spelled in another letter case', async () => {
    const state = await given({'Drums/a.wav': 'one'})
    fs.renameSync(path.join(lab.folder, 'Drums'), path.join(lab.folder, 'DRUMS'))
    expect(await scanFolder(lab.folder, state)).toEqual(NOTHING)
})

test('prefers the exact name, and matches by letter case only when there is one choice', () => {
    const file = (name: string) => ({name, path: name, size: 1, mtimeMs: 1})
    const files = [file('a.wav'), file('A.wav'), file('B.wav'), file('b.WAV'), file('C.wav')]
    const located = locate(files, ['a.wav', 'b.wav', 'c.wav', 'd.wav'])
    expect([...located].map(([name, found]) => [name, found.name])).toEqual([['a.wav', 'a.wav'], ['c.wav', 'C.wav']])
    expect(locate(files, ['a.wav', 'A.WAV']).get('A.WAV')?.name).toBe('A.wav')
})

test('a missing sample folder is FOLDER_UNAVAILABLE, not an empty one', async () => {
    const state = await given({'a.wav': 'one'})
    fs.rmSync(lab.folder, {recursive: true})
    await expect(scanFolder(lab.folder, state)).rejects.toMatchObject({code: 'FOLDER_UNAVAILABLE'})
})
