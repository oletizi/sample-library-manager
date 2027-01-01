/** Comparing an older copy with a real library, and taking in what that lacks. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {openParts} from "@/manager/library-parts"
import {SampleLibrary} from "@/manager/sample-library"
import {pictureOf} from "../sync/join-lab"
import {alterSecretly, bringIn, choose, compare, comparisonOf, damage, forget, importOf, oldFolder, storedFile} from "./import-lab"
import {carryOut, Contents, createLibraryLab, hashes, LibraryLab, listed, refusal, runner} from "./library-lab"
import {hashOf} from "./sample-folder"
import {CLEAN, createTwin, edit, journalOf, mergeOnly} from "./twin-lab"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
const notRoot = process.getuid?.() === 0 ? it.skip : it

let lab: LibraryLab
let library: SampleLibrary
beforeEach(async () => {
    lab = createLibraryLab()
    library = await lab.init(FILES)
})
afterEach(() => lab.cleanUp())

const headOf = async (): Promise<string> => (await library.status()).head

/** Folder and library have just these, and nothing is left to do. */
async function expectLibrary(files: Contents): Promise<void> {
    expect(lab.snapshot()).toEqual(files)
    expect(await listed(library)).toEqual(hashes(files))
    expect(await library.status()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
}

describe('one change', () => {
    it('swapped names move in the folder too, and one undo reverses it', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'snare', 'Drums/snare.wav': 'kick', 'Bass/sub.wav': 'sub'})
        const result = await bringIn(library, old, ...choose('moved', 'Drums'))
        expect(result).toMatchObject({affected: 2, kept: [], missing: [], comparison: {same: 3, elsewhere: [], allHeld: true}})
        await expectLibrary({...FILES, 'Drums/kick.wav': 'snare', 'Drums/snare.wav': 'kick'})
        await carryOut(library, {kind: 'undo', change: result.change})
        await expectLibrary(FILES)
    })

    it('moves and additions are one change, and one undo reverses both', async () => {
        const old = oldFolder(lab, {'Old/kick.wav': 'kick', 'Old/again.wav': 'kick', 'Drums/kick.wav': 'another', 'Bass/sub.wav': 'other', 'Hat/open.wav': 'open'})
        const before = (await library.log()).length
        const result = await bringIn(library, old, ...choose('copies', 'Old'), ...choose('moved', 'Old'))
        const after = {
            'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'Bass/sub (other version).wav': 'other', 'Hat/open.wav': 'open',
            'Old/again.wav': 'kick', 'Old/kick.wav': 'kick', 'Drums/kick.wav': 'another',
        }
        await expectLibrary(after)
        const [change, ...others] = await library.log()
        expect(others).toHaveLength(before)
        expect(change).toMatchObject({id: result.change, kind: 'add', summary: 'Import 4 samples and move 1, from an older copy'})
        await carryOut(library, {kind: 'undo', change: change.id})
        await expectLibrary(FILES)
        await carryOut(library, {kind: 'redo', change: change.id})
        await expectLibrary(after)
    })

    it('says nothing in the history of where the older copy is', async () => {
        const old = oldFolder(lab, {'Hat/open.wav': 'open', 'x.wav': 'kick'}, 'a telling name')
        await bringIn(library, old, ...choose('moved', ''))
        const git = (...args: string[]): string => execFileSync('git', [`--git-dir=${journalOf(lab)}`, ...args], {encoding: 'utf8'})
        const everything = git('log', '--all', '-p', '--format=raw')
        expect(everything).toContain('Hat/open.wav')
        expect(everything).not.toMatch(/telling name|outside/)
    })
})

describe('running it again', () => {
    it('after additions, copies and moves finds nothing to add and nothing to choose', async () => {
        const old = oldFolder(lab, {'A/kick.wav': 'kick', 'A/kick 2.wav': 'kick', 'B/snare.wav': 'snare', 'Bass/sub.wav': 'other', 'new.wav': 'new'})
        await bringIn(library, old, ...choose('moved', 'A'), ...choose('copies', 'A', 'B'))
        const head = await headOf()
        expect(await compare(library, old)).toEqual({
            files: 5, same: 5, older: [], added: [], besides: [], elsewhere: [], unusable: [], changed: [], notHeld: [], allHeld: true,
            notArchived: null, isArchive: false, notInOtherArchives: null, metadataFiles: 0, unreadableMetadataFolders: [], archivedLists: [],
        })
        expect(await bringIn(library, old)).toMatchObject({affected: 0, change: head, comparison: {allHeld: true}})
        expect(await headOf()).toBe(head)
    })

    it('after a file was put beside another adds no "(other version 2)"', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'other'})
        for (const affected of [1, 0]) {
            expect(await bringIn(library, old)).toMatchObject({affected, comparison: {same: 1, allHeld: true}})
            await expectLibrary({...FILES, 'Drums/kick (other version).wav': 'other'})
        }
    })

    it('two old folders with different sounds at one path give two versions beside it, and neither is added again', async () => {
        const folders = [oldFolder(lab, {'Drums/kick.wav': 'first'}, 'one'), oldFolder(lab, {'Drums/kick.wav': 'second'}, 'two')]
        for (const old of [...folders, ...folders]) {
            await bringIn(library, old)
        }
        await expectLibrary({...FILES, 'Drums/kick (other version).wav': 'first', 'Drums/kick (other version 2).wav': 'second'})
    })
})

describe('audio that this machine does not have', () => {
    /** An older version, a file to be left and a live sample, each without its audio here. */
    async function withoutAudio(): Promise<string> {
        await edit(lab, 'Drums/kick.wav', 'kick, better')
        await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
        const old = oldFolder(lab, {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'})
        forget(lab, 'kick', 'snare', 'sub')
        return old
    }

    it('an older version, a left file and a live sample whose audio is not here: the preview lists them as notHeld and allHeld is false', async () => {
        const old = await withoutAudio()
        expect(await compare(library, old, ...choose('leave', 'Bass'))).toMatchObject({
            same: 1, older: ['Drums/kick.wav'], elsewhere: [{folder: 'Bass', choice: 'leave'}],
            notHeld: ['Bass/sub.wav', 'Drums/kick.wav', 'Drums/snare.wav'], allHeld: false,
        })
    })

    it('importing them stores the audio byte for byte, records nothing, leaves the head, and then allHeld is true', async () => {
        const old = await withoutAudio()
        const [head, before] = [await headOf(), pictureOf(lab.folder)]
        const result = await bringIn(library, old, ...choose('leave', 'Bass'))
        expect(result).toMatchObject({change: head, affected: 0, comparison: {notHeld: [], allHeld: true}})
        expect(['kick', 'snare', 'sub'].map(lab.isStored)).toEqual([true, true, true])
        expect(await headOf()).toBe(head)
        expect(pictureOf(lab.folder)).toEqual(before)
        expect(await library.check()).toMatchObject({ok: true})
    })

    it('a damaged stored copy counts as not held, and an import replaces it', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare'})
        damage(lab, 'kick')
        expect(await compare(library, old)).toMatchObject({notHeld: ['Drums/kick.wav'], allHeld: false})
        expect(await bringIn(library, old)).toMatchObject({affected: 0, comparison: {notHeld: [], allHeld: true}})
        expect(lab.isStored('kick')).toBe(true)
    })

    it('a new sample whose audio is stored already, but damaged since the plan, is recorded with sound audio', async () => {
        const old = oldFolder(lab, {'More/kick.wav': 'kick'})
        const plan = await library.plan(importOf(old, ...choose('copies', '')))
        damage(lab, 'kick')
        expect(await library.apply(plan)).toMatchObject({affected: 1, missing: [], comparison: {allHeld: true}})
        expect(lab.isStored('kick')).toBe(true)
    })

    it('a stored copy that is damaged or lost while the import runs makes allHeld false', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'new.wav': 'new'})
        const spoiling = await lab.open({onStep: step => {
            if (step === 'state-saved') {
                damage(lab, 'new')
                forget(lab, 'snare')
            }
        }})
        expect(await bringIn(spoiling, old))
            .toMatchObject({affected: 1, comparison: {same: 3, notHeld: ['Drums/snare.wav', 'new.wav'], allHeld: false}})
    })

    it('a file removed by hand and one changed by hand are untouched by an import that only stores', async () => {
        const old = oldFolder(lab, FILES)
        lab.remove('Drums/snare.wav')
        lab.write('Bass/sub.wav', 'by hand')
        forget(lab, 'kick', 'snare', 'sub')
        const [before, status] = [pictureOf(lab.folder), await library.status()]
        expect(await bringIn(library, old)).toMatchObject({affected: 0, comparison: {allHeld: true}})
        expect(pictureOf(lab.folder)).toEqual(before)
        expect((await library.status()).scan).toEqual(status.scan)
        expect(status.scan).toMatchObject({missing: ['Drums/snare.wav'], edited: [{path: 'Bass/sub.wav'}]})
    })
})

describe('the older copy', () => {
    it('inside the library folder or its data, or around it, is refused, and so is one that is not there', async () => {
        for (const source of [lab.folder, path.join(lab.folder, 'Drums'), lab.data, path.join(lab.data, 'store'), lab.root]) {
            expect(await refusal(library.plan(importOf(source)))).toMatchObject({code: 'BAD_PATH'})
        }
        fs.symlinkSync(path.join(lab.folder, 'Drums'), path.join(lab.root, 'link'))
        expect(await refusal(library.plan(importOf(path.join(lab.root, 'link'))))).toMatchObject({code: 'BAD_PATH'})
        for (const source of [path.join(lab.root, 'nowhere'), lab.writeOutside('file.wav', 'x')]) {
            expect(await refusal(library.plan(importOf(source)))).toMatchObject({code: 'FOLDER_UNAVAILABLE', details: [source]})
        }
    })

    it('a dry run writes nothing, neither to the store nor to the journal', async () => {
        const old = oldFolder(lab, {'new.wav': 'new', 'Drums/kick.wav': 'kick'})
        forget(lab, 'kick')
        // Any command leaves the file of the lock.
        await library.finishPending()
        const parts = ['store', 'journal', 'staging', 'folder-state'].map(name => path.join(lab.data, name)).filter(fs.existsSync)
        const picture = (): object => [...parts.map(file => fs.statSync(file).isDirectory() ? pictureOf(file) : fs.readFileSync(file, 'utf8')),
            pictureOf(lab.folder), fs.readdirSync(lab.data).sort()]
        const before = picture()
        expect((await compare(library, old)).notHeld).toEqual(['Drums/kick.wav', 'new.wav'])
        expect(picture()).toEqual(before)
    })

    it('is never written to', async () => {
        const old = oldFolder(lab, {'x.wav': 'kick', 'Drums/kick.wav': 'other', 'new.wav': 'new', 'Bass/sub.wav': 'sub'})
        fs.chmodSync(path.join(old, 'new.wav'), 0o444)
        fs.symlinkSync('new.wav', path.join(old, 'link.wav'))
        forget(lab, 'sub')
        const before = pictureOf(old)
        await bringIn(library, old, ...choose('moved', ''))
        expect(lab.read('new.wav')).toBe('new')
        expect(pictureOf(old)).toEqual(before)
    })

    it('links are not followed and make allHeld false, .DS_Store does not', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'kick', '.DS_Store': 'x', 'Drums/.DS_Store': 'y'})
        expect(await compare(library, old)).toMatchObject({same: 1, unusable: [], allHeld: true})
        const elsewhere = oldFolder(lab, {'secret.wav': 'secret'}, 'elsewhere')
        fs.symlinkSync(elsewhere, path.join(old, 'Folder'))
        fs.symlinkSync(path.join(elsewhere, 'secret.wav'), path.join(old, 'Drums/file.wav'))
        fs.symlinkSync('nowhere', path.join(old, 'broken'))
        const {comparison, sources} = await library.plan(importOf(old))
        expect(comparison).toMatchObject({same: 1, added: [], unusable: ['Drums/file.wav', 'Folder', 'broken'], allHeld: false})
        expect(sources.map(file => file.path)).toEqual(['Drums/kick.wav'])
        expect(await bringIn(library, old)).toMatchObject({comparison: {allHeld: false}})
        expect(lab.isStored('secret')).toBe(false)
    })

    notRoot('what cannot be read is unusable, and the rest is compared and taken in', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'kick', 'shut.wav': 'shut', 'Shut/k.wav': 'k', 'new.wav': 'new'})
        fs.chmodSync(path.join(old, 'shut.wav'), 0)
        fs.chmodSync(path.join(old, 'Shut'), 0)
        try {
            const result = await bringIn(library, old)
            expect(comparisonOf(result)).toMatchObject({same: 2, unusable: ['Shut', 'shut.wav'], allHeld: false})
            await expectLibrary({...FILES, 'new.wav': 'new'})
            fs.chmodSync(old, 0)
            expect(await refusal(library.plan(importOf(old)))).toMatchObject({code: 'UNREADABLE_FILE'})
        } finally {
            fs.chmodSync(old, 0o755)
            fs.chmodSync(path.join(old, 'Shut'), 0o755)
        }
    })

    it('that is gone when the change is recorded gives no comparison, and the change is no failure', async () => {
        const old = oldFolder(lab, {'new.wav': 'new'})
        const losing = await lab.open({onStep: step => step === 'committed' ? fs.renameSync(old, `${old} away`) : undefined})
        expect(await bringIn(losing, old)).toMatchObject({affected: 1, comparison: null})
        await expectLibrary({...FILES, 'new.wav': 'new'})
    })

    it.each([['Kick.wav', 'kick.wav'], ['\u00e9.wav', 'e\u0301.wav']])('two spellings of one path, %j and %j, are both taken in', async (one, other) => {
        const old = oldFolder(lab, {[one]: 'first', [other]: 'second'})
        // Most disks of a Mac have only one of them.
        const isBoth = fs.readdirSync(old).length === 2
        const {comparison} = await bringIn(library, old)
        expect(comparison).toMatchObject({same: isBoth ? 2 : 1, unusable: [], allHeld: true})
        expect(lab.isStored('second')).toBe(true)
        expect(Object.keys(await listed(library)).filter(name => name.includes('(other version)'))).toHaveLength(isBoth ? 1 : 0)
        expect(await bringIn(library, old)).toMatchObject({affected: 0})
    })
})

describe('between the plan and applying it', () => {
    const OLD = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'old snare', 'Left/sub.wav': 'sub', 'new.wav': 'new'}

    async function planned(): Promise<{old: string; apply: () => Promise<unknown>}> {
        await edit(lab, 'Drums/snare.wav', 'old snare')
        await edit(lab, 'Drums/snare.wav', 'snare')
        const old = oldFolder(lab, OLD)
        const plan = await library.plan(importOf(old, ...choose('leave', 'Left')))
        expect(plan.comparison).toMatchObject({same: 1, older: ['Drums/snare.wav'], added: ['new.wav'], elsewhere: [{choice: 'leave'}]})
        return {old, apply: () => library.apply(plan)}
    }

    async function expectRefused(apply: () => Promise<unknown>, name: string): Promise<void> {
        const [head, before] = [await headOf(), lab.snapshot()]
        expect(await refusal(apply())).toMatchObject({code: 'STALE_PLAN', details: [name]})
        expect([await headOf(), lab.snapshot(), lab.isStored('new')]).toEqual([head, before, false])
    }

    it.each([['same', 'Drums/kick.wav', 'KICK'], ['older', 'Drums/snare.wav', 'OLD SNARE'], ['left', 'Left/sub.wav', 'SUB'], ['added', 'new.wav', 'NEW']])(
        'a file altered with its size and date kept is STALE_PLAN, also if it was %s', async (_, name, content) => {
            const {old, apply} = await planned()
            alterSecretly(path.join(old, name), content)
            await expectRefused(apply, name)
        })

    it('a file that came or went is STALE_PLAN, and so is a link', async () => {
        const {old, apply} = await planned()
        const file = path.join(old, 'Drums/more.wav')
        fs.writeFileSync(file, 'kick')
        await expectRefused(apply, 'Drums/more.wav')
        fs.rmSync(file)
        fs.symlinkSync('nowhere', file)
        await expectRefused(apply, 'Drums/more.wav')
        fs.renameSync(file, path.join(lab.root, 'away'))
        fs.renameSync(path.join(old, 'Drums/kick.wav'), path.join(lab.root, 'kick'))
        await expectRefused(apply, 'Drums/kick.wav')
        fs.renameSync(path.join(lab.root, 'kick'), path.join(old, 'Drums/kick.wav'))
        // As it was, and another date is no other content.
        fs.utimesSync(path.join(old, 'new.wav'), 1, 1)
        await apply()
        expect(lab.read('new.wav')).toBe('new')
    })

    it('a change to the library is STALE_PLAN', async () => {
        const {apply} = await planned()
        await carryOut(library, {kind: 'delete', path: 'Bass'})
        expect(await refusal(apply())).toMatchObject({code: 'STALE_PLAN'})
    })

    it('a file altered secretly while the import runs is read again for the comparison at the end', async () => {
        const old = oldFolder(lab, {'Drums/kick.wav': 'kick', 'new.wav': 'new'})
        const altering = await lab.open({onStep: step => step === 'committed' ? alterSecretly(path.join(old, 'Drums/kick.wav'), 'KICK') : undefined})
        expect(await bringIn(altering, old)).toMatchObject({affected: 1, comparison: {notHeld: ['Drums/kick.wav'], allHeld: false}})
    })
})

it('nothing is applied while a choice is open: NEEDS_CONFIRMATION, naming the folders', async () => {
    const old = oldFolder(lab, {'x.wav': 'kick', 'A/a.wav': 'snare', 'A/b.wav': 'snare', 'new.wav': 'new'})
    const head = await headOf()
    expect(await refusal(bringIn(library, old))).toMatchObject({code: 'NEEDS_CONFIRMATION', details: ['A', '.']})
    expect(await refusal(bringIn(library, old, ...choose('moved', '')))).toMatchObject({code: 'NEEDS_CONFIRMATION', details: ['A']})
    expect([await headOf(), lab.isStored('new')]).toEqual([head, false])
})

it('contentsBySample gives every content that each sample has had', async () => {
    await edit(lab, 'Drums/kick.wav', 'kick 2')
    await carryOut(library, {kind: 'delete', path: 'Drums/kick.wav'})
    const {journal} = await openParts(lab.folder, runner, () => new Date())
    const found = [...(await journal.contentsBySample()).values()].map(contents => [...contents].sort())
    expect(found.sort()).toEqual([[hashOf('kick'), hashOf('kick 2')].sort(), [hashOf('snare')], [hashOf('sub')]].sort())
})

describe('space', () => {
    const GIB = 1024 ** 3
    /** So much more than 1 GiB is free, and copies share nothing. */
    const having = (more: number) => ({freeBytes: async () => GIB + more, limits: {transfer: {files: 1, bytes: 1024, idleS: 120}}})

    beforeEach(() => {
        const file = path.join(lab.data, 'machine.json')
        fs.writeFileSync(file, `${JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), sharesBlocks: false})}\n`)
    })

    it('counts the store and the folder, and refuses before anything is written', async () => {
        const old = oldFolder(lab, {'new.wav': 'n'.repeat(100), 'Drums/kick.wav': 'k'.repeat(50)})
        const head = await headOf()
        const failure = await refusal(bringIn(await lab.open(having(299)), old))
        expect(failure).toMatchObject({code: 'NO_SPACE', message: expect.stringContaining('needs 300 bytes')})
        expect([await headOf(), lab.isStored('n'.repeat(100))]).toEqual([head, false])
        expect(await bringIn(await lab.open(having(300)), old)).toMatchObject({affected: 2, comparison: {allHeld: true}})
    })

    it('counts nothing for the folder that does not belong on this machine', async () => {
        await carryOut(library, {kind: 'release', folders: ['Drums']})
        const old = oldFolder(lab, {'new.wav': 'n'.repeat(100), 'Drums/ride.wav': 'r'.repeat(50)})
        const files = lab.snapshot()
        expect(await refusal(bringIn(await lab.open(having(249)), old))).toMatchObject({code: 'NO_SPACE', message: expect.stringContaining('needs 250 bytes')})
        expect(await bringIn(await lab.open(having(250)), old)).toMatchObject({affected: 2, kept: [], comparison: {allHeld: true}})
        expect(lab.snapshot()).toEqual({...files, 'new.wav': 'n'.repeat(100)})
    })

    it('an import that only stores counts the store only', async () => {
        const [one, two] = ['1'.repeat(100), '2'.repeat(100)]
        const old = oldFolder(lab, {'1.wav': one, '2.wav': two})
        // They come from another machine, and their audio does not, so the folder waits for them.
        const other = createTwin(lab)
        try {
            await carryOut(await other.open(), {kind: 'add', sources: [path.join(old, '1.wav'), path.join(old, '2.wav')], into: ''})
            await mergeOnly(lab, other)
        } finally {
            other.cleanUp()
        }
        expect(await library.status()).toMatchObject({waiting: ['1.wav', '2.wav'], sharing: {missing: ['1.wav', '2.wav']}})
        // Both, and the second copy of one while it is taken in. The folder would need 200 more if it were written to.
        expect(await refusal(bringIn(await lab.open(having(299)), old))).toMatchObject({code: 'NO_SPACE', message: expect.stringContaining('needs 300 bytes')})
        expect(await bringIn(await lab.open(having(300)), old)).toMatchObject({affected: 0, comparison: {allHeld: true}})
        expect(fs.existsSync(storedFile(lab, one))).toBe(true)
    })
})
