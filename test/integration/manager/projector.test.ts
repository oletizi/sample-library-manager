import fs from "node:fs"
import path from "node:path"
import {scanFolder} from "@/manager/folder-scanner"
import {createCloner} from "@/manager/file-cloner"
import {FolderState} from "@/manager/folder-state"
import {createCommandRunner} from "@/manager/process"
import {createProjector} from "@/manager/projector"
import {LibraryPath, SampleRecord} from "@/manager/types"
import {createSampleFolder, HEAD_1, HEAD_2, hashOf, record, SampleFolder} from "./sample-folder"

let lab: SampleFolder

beforeEach(() => {
    lab = createSampleFolder()
})

afterEach(() => lab.remove())

const at = (name: string): string => path.join(lab.folder, name)
const inode = (name: string): number => fs.statSync(at(name)).ino

/** The state for one file per record, holding the given contents, whose records are numbered from 1. */
async function given(files: Record<LibraryPath, string>): Promise<FolderState> {
    return lab.given(Object.entries(files).map(([name, content], index) => record(index + 1, name, content)), files)
}

async function editedPaths(state: FolderState): Promise<LibraryPath[]> {
    return (await scanFolder(lab.folder, state)).edited.map(edit => edit.path)
}

test('puts back a missing file', async () => {
    const state = await given({'Drums/k.wav': 'one', 'b.wav': 'two'})
    fs.rmSync(at('Drums'), {recursive: true})
    const records = [record(1, 'Drums/k.wav', 'one'), record(2, 'b.wav', 'two')]
    const result = await lab.project(HEAD_2, records, state)
    expect(lab.contents()).toEqual({'Drums/k.wav': 'one', 'b.wav': 'two'})
    expect(fs.statSync(at('Drums/k.wav')).mode & 0o777).toBe(0o644)
    expect(result).toMatchObject({written: 1, removed: 0, kept: [], state: {applied: HEAD_2}})
    expect(await scanFolder(lab.folder, result.state)).toEqual({missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []})
    expect(fs.readdirSync(lab.staging)).toEqual([])
})

test('changes nothing when nothing changed', async () => {
    const state = await given({'k.wav': 'one'})
    const before = inode('k.wav')
    const result = await lab.project(HEAD_2, [record(1, 'k.wav', 'one')], state)
    expect(result).toEqual({state: {applied: HEAD_2, entries: state.entries}, written: 0, placed: [], removed: 0, kept: [], missing: []})
    expect(inode('k.wav')).toBe(before)
    expect(fs.existsSync(lab.aside)).toBe(false)
})

test('moves without rewriting: inode is unchanged', async () => {
    const state = await given({'a/k.wav': 'one'})
    const before = inode('a/k.wav')
    const result = await lab.project(HEAD_2, [record(1, 'b/c/k.wav', 'one')], state)
    expect(lab.contents()).toEqual({'b/c/k.wav': 'one'})
    expect(inode('b/c/k.wav')).toBe(before)
    expect(result).toMatchObject({written: 0, removed: 0, kept: []})
    expect([...result.state.entries.keys()]).toEqual(['b/c/k.wav'])
})

test('swaps two paths, and renames kick.wav to Kick.wav', async () => {
    const state = await given({'x.wav': 'one', 'y.wav': 'two', 'drums/kick.wav': 'three', 'low/s.wav': 'four'})
    await lab.project(HEAD_2, [record(1, 'y.wav', 'one'), record(2, 'x.wav', 'two'),
        record(3, 'drums/Kick.wav', 'three'), record(4, 'Low/s.wav', 'four')], state)
    expect(lab.contents()).toEqual({'x.wav': 'two', 'y.wav': 'one', 'drums/Kick.wav': 'three', 'Low/s.wav': 'four'})
})

test('a file becomes a folder, and a folder a file', async () => {
    const state = await given({'a': 'one', 'b/c': 'two'})
    await lab.project(HEAD_2, [record(1, 'a/a', 'one'), record(2, 'b', 'two')], state)
    expect(lab.contents()).toEqual({'a/a': 'one', 'b': 'two'})
})

test('replaces content only when the file on disk is what we wrote', async () => {
    const state = await given({'k.wav': 'old!', 'other.wav': 'old2'})
    await lab.ingest('new!')
    lab.editSecretly('k.wav', 'edit')
    const records = [record(1, 'k.wav', 'new!'), record(2, 'other.wav', 'new!')]
    const result = await lab.project(HEAD_2, records, state)
    expect(result.kept).toEqual(['k.wav'])
    expect(lab.read('k.wav')).toBe('edit')
    expect(result.state.entries.get('k.wav')?.hash).toBe(hashOf('old!'))
    expect(lab.read('other.wav')).toBe('new!')
    expect(await editedPaths(result.state)).toEqual(['k.wav'])
    // Nor the next time, when the edit is known.
    const again = await lab.project(HEAD_2, records, result.state)
    expect(again.kept).toEqual(['k.wav'])
    expect(again.state).toEqual(result.state)
})

test('takes over a file that already is what the journal wants', async () => {
    const state = await given({'k.wav': 'old!', 'l.wav': 'old2'})
    await lab.ingest('new!')
    lab.write('k.wav', 'new!')
    lab.editSecretly('l.wav', 'new!')
    lab.write('u.wav', 'new!')
    const inodes = ['k.wav', 'l.wav', 'u.wav'].map(inode)
    const result = await lab.project(HEAD_2,
        [record(1, 'k.wav', 'new!'), record(2, 'l.wav', 'new!'), record(3, 'u.wav', 'new!')], state)
    expect(result).toMatchObject({written: 0, removed: 0, kept: []})
    expect(['k.wav', 'l.wav', 'u.wav'].map(inode)).toEqual(inodes)
    expect([...result.state.entries.values()].map(entry => entry.hash)).toEqual(Array(3).fill(hashOf('new!')))
})

test('replaces an edit that was just recorded', async () => {
    const state = await given({'k.wav': 'old!'})
    await lab.ingest('new!', 'edit')
    lab.write('k.wav', 'edit')
    const records = [record(1, 'k.wav', 'new!'), record(2, 'k (edited copy).wav', 'edit')]
    const result = await lab.project(HEAD_2, records, state, {recorded: new Map([['k.wav', hashOf('edit')]])})
    expect(result.kept).toEqual([])
    expect(lab.contents()).toEqual({'k.wav': 'new!', 'k (edited copy).wav': 'edit'})
    expect(result.state.entries.get('k.wav')?.hash).toBe(hashOf('new!'))
})

test('does not trust a recorded content that the store lacks', async () => {
    const state = await given({'k.wav': 'old!'})
    lab.write('k.wav', 'edit')
    const result = await lab.project(HEAD_2, [], state, {recorded: new Map([['k.wav', hashOf('edit')]])})
    expect(result.kept).toEqual(['k.wav'])
    expect(lab.read('k.wav')).toBe('edit')
})

test('what was recorded from one file does not make another one replaceable', async () => {
    const state = await given({'k.wav': 'old1', 'l.wav': 'old2', 'm.wav': 'old3'})
    await lab.ingest('edit', 'new!')
    for (const name of ['k.wav', 'l.wav', 'm.wav']) {
        lab.write(name, 'edit')
    }
    const recorded = new Map([['k.wav', hashOf('edit')], ['m.wav', hashOf('new!')]])
    const result = await lab.project(HEAD_2, [record(1, 'k.wav', 'new!'), record(2, 'l.wav', 'new!')], state, {recorded})
    expect([...result.kept].sort()).toEqual(['l.wav', 'm.wav'])
    expect(lab.contents()).toEqual({'k.wav': 'new!', 'l.wav': 'edit', 'm.wav': 'edit'})
    expect((await editedPaths(result.state)).sort()).toEqual(['l.wav', 'm.wav'])
})

test('a moved file carries its unrecorded edit and its base hash', async () => {
    const state = await given({'a.wav': 'one'})
    lab.write('a.wav', 'edit')
    const result = await lab.project(HEAD_2, [record(1, 'b.wav', 'one')], state)
    expect(lab.contents()).toEqual({'b.wav': 'edit'})
    expect(result.state.entries.get('b.wav')?.hash).toBe(hashOf('one'))
    expect(await editedPaths(result.state)).toEqual(['b.wav'])
})

test('never removes an edited file whose sample was deleted', async () => {
    const state = await given({'a.wav': 'one', 'b.wav': 'two'})
    lab.editSecretly('a.wav', 'ONE')
    lab.write('b.wav', 'longer')
    const result = await lab.project(HEAD_2, [record(1, 'a.wav', 'one', true)], state)
    expect([...result.kept].sort()).toEqual(['a.wav', 'b.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'ONE', 'b.wav': 'longer'})
    expect((await editedPaths(result.state)).sort()).toEqual(['a.wav', 'b.wav'])
})

test('keeps a deleted sample whose content the store lacks', async () => {
    const state = await given({'a.wav': 'one'})
    fs.rmSync(lab.store.pathOf(hashOf('one')))
    const result = await lab.project(HEAD_2, [], state)
    expect(result).toMatchObject({kept: ['a.wav'], removed: 0})
    expect(lab.read('a.wav')).toBe('one')
    expect(result.state.entries).toEqual(state.entries)
})

test('never overwrites an unknown file in the way', async () => {
    const state = await given({'a.wav': 'one', 'c.wav': 'three'})
    await lab.ingest('new')
    lab.write('b.wav', 'unknown')
    lab.write('n.wav', 'unknown')
    // c.wav cannot take the place of a.wav, which has to stay.
    const records = [record(1, 'b.wav', 'one'), record(2, 'n.wav', 'new'), record(3, 'a.wav', 'three')]
    const blockedState: FolderState = {...state, entries: new Map([...state.entries]
        .map(([name, entry]) => [name, name === 'c.wav' ? {...entry, id: records[2].id} : entry]))}
    let steps = 0
    const result = await lab.project(HEAD_2, records, blockedState, {onStep: () => steps++})
    expect(steps).toBe(0)
    expect([...result.kept].sort()).toEqual(['a.wav', 'b.wav', 'n.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'one', 'b.wav': 'unknown', 'c.wav': 'three', 'n.wav': 'unknown'})
    expect([...result.state.entries.keys()].sort()).toEqual(['a.wav', 'c.wav'])
})

test('a move stays when what should make room for it holds an edit', async () => {
    const state = await given({'a.wav': 'one', 'b.wav': 'two'})
    lab.editSecretly('a.wav', 'ONE')
    const result = await lab.project(HEAD_2, [record(2, 'a.wav', 'two')], state)
    expect(result.kept).toEqual(['a.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'ONE', 'b.wav': 'two'})
    expect(await editedPaths(result.state)).toEqual(['a.wav'])
})

test('of a chain of moves, all stay when the first cannot go', async () => {
    const state = await given({'c.wav': 'three', 'b.wav': 'two', 'a.wav': 'one'})
    lab.editSecretly('a.wav', 'ONE')
    const result = await lab.project(HEAD_2, [record(1, 'b.wav', 'three'), record(2, 'a.wav', 'two')], state)
    expect([...result.kept].sort()).toEqual(['a.wav', 'b.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'ONE', 'b.wav': 'two', 'c.wav': 'three'})
})

test('keeps an unrecorded edit even if its content happens to be stored', async () => {
    const state = await given({'a.wav': 'one'})
    await lab.ingest('two')
    lab.editSecretly('a.wav', 'two')
    expect((await lab.project(HEAD_2, [], state)).kept).toEqual(['a.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'two'})
})

test('puts a file back when its new folder is replaced by a link meanwhile', async () => {
    const state = await given({'a.wav': 'one', 'Drums/k.wav': 'two'})
    const elsewhere = path.join(lab.root, 'elsewhere')
    const records = [record(1, 'Drums/a.wav', 'one'), record(2, 'Drums/k.wav', 'two')]
    const result = await lab.project(HEAD_2, records, state, {
        onStep: step => {
            if (step === 'moved') {
                fs.renameSync(at('Drums'), elsewhere)
                fs.symlinkSync(elsewhere, at('Drums'))
            }
        },
    })
    expect(result.kept).toEqual(['Drums/a.wav'])
    expect(lab.read('a.wav')).toBe('one')
    expect(fs.readdirSync(elsewhere)).toEqual(['k.wav'])
})

test('puts a file back when something appears in its new place meanwhile', async () => {
    const state = await given({'a.wav': 'one'})
    lab.write('a.wav', 'edit')
    const result = await lab.project(HEAD_2, [record(1, 'b.wav', 'one')], state,
        {onStep: step => step === 'moved' && lab.write('b.wav', 'sudden')})
    expect(result.kept).toEqual(['b.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'edit', 'b.wav': 'sudden'})
    expect(await editedPaths(result.state)).toEqual(['a.wav'])
})

test('removes folders left empty or holding only .DS_Store', async () => {
    const state = await given({'a/b/k.wav': 'one', 'c/l.wav': 'two', 'd/m.wav': 'three', 'e/n.wav': 'four'})
    lab.write('a/b/.DS_Store', 'x')
    lab.write('d/unknown.wav', 'x')
    fs.symlinkSync('nowhere', at('e/link'))
    await lab.project(HEAD_2, [], state)
    expect(fs.readdirSync(lab.folder).sort()).toEqual(['d', 'e'])
    expect(lab.read('d/unknown.wav')).toBe('x')
})

test('leaves the owner\'s empty folders', async () => {
    const state = await given({'a/k.wav': 'one'})
    fs.mkdirSync(at('mine'))
    fs.mkdirSync(at('a/mine'))
    await lab.project(HEAD_2, [record(1, 'b.wav', 'one')], state)
    expect(fs.readdirSync(lab.folder).sort()).toEqual(['a', 'b.wav', 'mine'])
    expect(fs.readdirSync(at('a'))).toEqual(['mine'])
})

test('writes nothing through a linked folder', async () => {
    const state = await given({'a.wav': 'one', 'Drums/k.wav': 'two'})
    await lab.ingest('three')
    const elsewhere = path.join(lab.root, 'elsewhere')
    let steps = 0
    fs.renameSync(at('Drums'), elsewhere)
    fs.symlinkSync(elsewhere, at('Drums'))
    fs.symlinkSync('a.wav', at('l.wav'))
    const result = await lab.project(HEAD_2, [record(1, 'Drums/a.wav', 'one'), record(2, 'Drums/k.wav', 'two'),
        record(3, 'Drums/deep/n.wav', 'three'), record(4, 'l.wav', 'three')], state, {onStep: () => steps++})
    expect(steps).toBe(0)
    expect([...result.kept].sort()).toEqual(['Drums/a.wav', 'Drums/deep/n.wav', 'Drums/k.wav', 'l.wav'])
    expect(fs.readdirSync(elsewhere)).toEqual(['k.wav'])
    expect(lab.read('a.wav')).toBe('one')
    expect(fs.lstatSync(at('l.wav')).isSymbolicLink()).toBe(true)
    expect([...result.state.entries.keys()]).toEqual(['a.wav'])
})

test('plans around a link that differs from the folder only in letter case, where the disk ignores case', async () => {
    const state = await given({'a.wav': 'one'})
    const elsewhere = path.join(lab.root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    fs.symlinkSync(elsewhere, at('DRUMS'))
    let steps = 0
    const result = await lab.project(HEAD_2, [record(1, 'Drums/a.wav', 'one')], state, {onStep: () => steps++})
    expect(fs.readdirSync(elsewhere)).toEqual([])
    if (lab.caseSensitive) {
        expect(result.kept).toEqual([])
        expect(lab.read('Drums/a.wav')).toBe('one')
    } else {
        // Not even moved out and back.
        expect(steps).toBe(0)
        expect(result.kept).toEqual(['Drums/a.wav'])
        expect(lab.read('a.wav')).toBe('one')
    }
})

test('moves and replaces files whose names are stored in NFD', async () => {
    const [folder, one, two] = ['Café', 'é.wav', 'ü.wav'].map(name => name.normalize('NFC'))
    const state = await given({[`${folder}/${one}`]: 'one', [`${folder}/${two}`]: 'two'})
    await lab.ingest('new')
    fs.rmSync(at(folder), {recursive: true})
    lab.write(`${folder}/${one}`.normalize('NFD'), 'one')
    lab.write(`${folder}/${two}`.normalize('NFD'), 'two')
    const result = await lab.project(HEAD_2,
        [record(1, 'plain.wav', 'one'), record(2, `${folder}/${two}`, 'new'), record(3, `${folder}/n.wav`, 'new')], state)
    expect(result.kept).toEqual([])
    expect(lab.contents()).toEqual({'plain.wav': 'one', [`${folder}/${two}`]: 'new', [`${folder}/n.wav`]: 'new'})
    // New files go into the folder that is there, not into a second one that looks the same.
    expect(fs.readdirSync(lab.folder)).toHaveLength(2)
})

test('touches neither of two files with one NFC name, where the disk allows them', async () => {
    const nfc = 'é.wav'.normalize('NFC')
    const state = await given({[nfc]: 'one'})
    await lab.ingest('new')
    lab.write(nfc.normalize('NFD'), 'two')
    if (fs.readdirSync(lab.folder).length === 2) {
        expect((await lab.project(HEAD_2, [record(1, nfc, 'new')], state)).kept).toEqual([nfc])
        expect(fs.readdirSync(lab.folder).map(lab.read).sort()).toEqual(['one', 'two'])
    } else {
        expect((await lab.project(HEAD_2, [record(1, nfc, 'new')], state)).kept).toEqual([nfc])
        expect(lab.contents()).toEqual({[nfc]: 'two'})
    }
})

test('copies a thousand identical files with a few commands', async () => {
    await lab.ingest('same')
    let commands = 0
    const real = createCommandRunner()
    const cloner = createCloner({
        run: (command, args, options) => {
            commands++
            return real.run(command, args, options)
        },
    }, false)
    const {folder, aside, staging, store} = lab
    const records = Array.from({length: 1000}, (_, index) => record(index, `s/${index}.wav`, 'same'))
    const result = await createProjector({folder, aside, staging, store, cloner})
        .project(HEAD_2, records, {applied: null, entries: new Map()})
    expect(result.written).toBe(1000)
    expect(new Set(Object.values(lab.contents()))).toEqual(new Set(['same']))
    expect(commands).toBeLessThanOrEqual(13)
})

test('takes nothing out through a folder that became a link meanwhile', async () => {
    const state = await given({'a/k.wav': 'one', 'b/l.wav': 'two'})
    const elsewhere = path.join(lab.root, 'elsewhere')
    const records = [record(1, 'k.wav', 'one'), record(2, 'l.wav', 'two')]
    await expect(lab.project(HEAD_2, records, state, {
        onStep: () => {
            if (!fs.existsSync(elsewhere)) {
                fs.renameSync(at('b'), elsewhere)
                fs.symlinkSync(elsewhere, at('b'))
            }
        },
    })).rejects.toMatchObject({code: 'FOLDER_UNAVAILABLE'})
    expect(fs.readdirSync(elsewhere)).toEqual(['l.wav'])
    const result = await lab.project(HEAD_2, records, state)
    expect(result.kept).toEqual([])
    expect(fs.readdirSync(elsewhere)).toEqual(['l.wav'])
    expect(lab.read('k.wav')).toBe('one')
    expect(lab.read('l.wav')).toBe('two')
})

test('a link to itself does not stop the rest', async () => {
    const state = await given({'a.wav': 'one', 'b.wav': 'two'})
    fs.symlinkSync('LOOP', at('LOOP'))
    const result = await lab.project(HEAD_2, [record(1, 'loop/deep/a.wav', 'one'), record(2, 'c.wav', 'two')], state)
    expect(lab.read('c.wav')).toBe('two')
    expect(result.kept).toEqual(lab.caseSensitive ? [] : ['loop/deep/a.wav'])
})

test('works in a folder spelled in another letter case', async () => {
    const state = await given({'Drums/a.wav': 'one', 'Drums/b.wav': 'two'})
    fs.renameSync(at('Drums'), at('DRUMS'))
    const result = await lab.project(HEAD_2, [record(1, 'Drums/a.wav', 'one'), record(2, 'c.wav', 'two')], state)
    expect(lab.contents()).toEqual({'DRUMS/a.wav': 'one', 'c.wav': 'two'})
    expect([...result.state.entries.keys()].sort()).toEqual(['Drums/a.wav', 'c.wav'])
})

describe.each(['missing', 'cut short'])('stored content that is %s', fault => {
    /** Stores the content and then breaks the stored copy. */
    async function spoil(content: string): Promise<void> {
        await lab.ingest(content)
        const stored = lab.store.pathOf(hashOf(content))
        fs.rmSync(stored)
        if (fault === 'cut short') {
            fs.writeFileSync(stored, content.slice(1))
        }
    }

    async function repair(content: string): Promise<void> {
        fs.rmSync(lab.store.pathOf(hashOf(content)), {force: true})
        await lab.ingest(content)
    }

    test('leaves the old version, carries on with the rest, and is placed once it is back', async () => {
        const state = await given({'k.wav': 'one', 'm.wav': 'two', 'o.wav': 'three'})
        await spoil('version 2')
        await spoil('other')
        await spoil('new one')
        const records = [record(1, 'k.wav', 'version 2'), record(2, 'n.wav', 'two'), record(3, 'Moved/o.wav', 'other'),
            record(4, 'new.wav', 'new one')]
        const result = await lab.project(HEAD_2, records, state)
        expect([...result.missing].sort()).toEqual(['Moved/o.wav', 'k.wav', 'new.wav'])
        expect(result.kept).toEqual([])
        expect(lab.contents()).toEqual({'k.wav': 'one', 'n.wav': 'two', 'Moved/o.wav': 'three'})
        expect(await editedPaths(result.state)).toEqual([])

        for (const content of ['version 2', 'other', 'new one']) {
            await repair(content)
        }
        const later = await lab.project(HEAD_2, records, result.state)
        expect(later).toMatchObject({missing: [], kept: []})
        expect(lab.contents()).toEqual({'k.wav': 'version 2', 'n.wav': 'two', 'Moved/o.wav': 'other', 'new.wav': 'new one'})
    })

    test('is not missing while the right file is in the folder', async () => {
        const state = await given({'k.wav': 'one', 'l.wav': 'two'})
        await spoil('one')
        await spoil('brought back')
        lab.write('u.wav', 'brought back')
        const records = [record(1, 'moved.wav', 'one'), record(2, 'l.wav', 'two'), record(3, 'u.wav', 'brought back')]
        expect(await lab.project(HEAD_2, records, state)).toMatchObject({missing: [], kept: []})
        expect(lab.contents()).toEqual({'moved.wav': 'one', 'l.wav': 'two', 'u.wav': 'brought back'})
    })
})

test('a missing sample folder is FOLDER_UNAVAILABLE, and is not made', async () => {
    const state = await given({'k.wav': 'one'})
    fs.rmSync(lab.folder, {recursive: true})
    await expect(lab.project(HEAD_2, [record(1, 'k.wav', 'one')], state))
        .rejects.toMatchObject({code: 'FOLDER_UNAVAILABLE'})
    expect(fs.existsSync(lab.folder)).toBe(false)
})

test('without a state, takes over what matches and leaves the rest', async () => {
    await given({'a.wav': 'one', 'b.wav': 'two'})
    lab.write('b.wav', 'edit')
    const records: SampleRecord[] = [record(1, 'a.wav', 'one'), record(2, 'b.wav', 'two')]
    const result = await lab.project(HEAD_1, records, {applied: null, entries: new Map()})
    expect(result.kept).toEqual(['b.wav'])
    expect([...result.state.entries.keys()]).toEqual(['a.wav'])
    expect(lab.contents()).toEqual({'a.wav': 'one', 'b.wav': 'edit'})
})
