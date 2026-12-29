/** Files that other programs leave beside samples are no samples, and stay just as they are. */
import fs from "node:fs"
import path from "node:path"
import {initLibrary, SampleLibrary} from "@/manager/sample-library"
import {LibraryPath, Operation, SkippedMetadata} from "@/manager/types"
import {bringIn, compare, comparisonOf, importOf, oldFolder} from "./import-lab"
import {carryOut, Contents, createLibraryLab, depsWith, LibraryLab, listed, refusal} from "./library-lab"
import {LEFT, LEFT_COUNT, putIn, recordAs} from "./skipped-lab"
import {CLEAN, createTwin, pull, stateOf} from "./twin-lab"

const FILES: Contents = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}

let lab: LibraryLab
let library: SampleLibrary
beforeEach(async () => {
    lab = createLibraryLab()
    library = await lab.init(FILES)
})
afterEach(() => lab.cleanUp())

const notRoot = process.getuid?.() === 0 ? it.skip : it
const namesOf = async (): Promise<string[]> => Object.keys(await listed(library)).sort()
const doing = (operation: Operation) => carryOut(library, operation)
const leftIn = (files: Contents): Contents => Object.fromEntries(Object.keys(LEFT).filter(name => name in files).map(name => [name, files[name]]))

describe('what is read from a folder', () => {
    it('init leaves them out, wherever they are, and tells how many there were', async () => {
        const other = createLibraryLab()
        try {
            putIn(other, {...FILES, ...LEFT, '.DS_Store': 'finder', 'Drums/PAResources/.DS_Store': 'finder'})
            const told: SkippedMetadata[] = []
            const options = {machineName: 'studio', acceptDoubleSpace: true, onSkipped: (metadata: SkippedMetadata) => told.push(metadata)}
            const made = await initLibrary(other.folder, options, depsWith())
            expect(Object.keys(await listed(made)).sort()).toEqual(Object.keys(FILES).sort())
            expect(told).toEqual([{metadataFiles: LEFT_COUNT, unreadableMetadataFolders: []}])
            expect(leftIn(other.snapshot())).toEqual(LEFT)
            expect((await made.status()).scan).toEqual(CLEAN)
        } finally {
            other.cleanUp()
        }
    })

    it('add leaves them out, and tells how many there were', async () => {
        Object.entries({'Pack/hat.wav': 'hat', 'Pack/hat.wav.asd': 'warp', 'Pack/PAResources/a/b.png': 'art', 'Pack/.DS_Store': 'x'})
            .forEach(([name, content]) => lab.writeOutside(name, content))
        const source = path.join(lab.root, 'outside', 'Pack')
        expect(await library.plan({kind: 'add', sources: [source], into: ''})).toMatchObject({metadataFiles: 2, ingests: [{}]})
        expect(await doing({kind: 'add', sources: [source], into: ''})).toMatchObject({affected: 1, metadataFiles: 2})
        expect(await namesOf()).toEqual([...Object.keys(FILES), 'Pack/hat.wav'].sort())
        expect(lab.has('Pack/hat.wav.asd')).toBe(false)
        const none = lab.writeOutside('single.wav', 'single')
        expect(await doing({kind: 'add', sources: [none], into: ''})).toMatchObject({affected: 1, metadataFiles: 0})
    })

    it('record leaves them out, and tells how many there were in what it was asked about', async () => {
        putIn(lab)
        lab.write('Drums/hat.wav', 'hat')
        lab.write('Bass/new.wav', 'new')
        expect(await doing({kind: 'record', paths: ['Bass']})).toMatchObject({affected: 1, metadataFiles: 0})
        expect(await doing({kind: 'record'})).toMatchObject({affected: 1, metadataFiles: LEFT_COUNT})
        expect(await namesOf()).toEqual([...Object.keys(FILES), 'Bass/new.wav', 'Drums/hat.wav'].sort())
        const nothing = await refusal(library.plan({kind: 'record'}))
        expect(nothing).toMatchObject({code: 'NOTHING_TO_DO', message: expect.stringContaining(`Skipped ${LEFT_COUNT} files`)})
    })

    it('status and check do not mention them', async () => {
        putIn(lab)
        const {scan, inTheWay, waiting} = await library.status()
        expect({scan, inTheWay, waiting}).toEqual({scan: CLEAN, inTheWay: [], waiting: []})
        expect(await library.check()).toMatchObject({ok: true, edited: [], absent: [], waiting: [], unreadable: []})
    })

    it('presets, kits, racks, clips and sets are taken in, and so are a folder and a file whose names are only skipped for the other', async () => {
        const content = ['Rack.adg', 'Clip.alc', 'Set.als', 'Piano.nki', 'Kit.nbkt', 'Group.mxgrp', 'Loops.asd/loop.wav', 'Art/PAResources', 'cover.png']
        content.forEach(name => lab.write(name, `content of ${name}`))
        expect(await doing({kind: 'record'})).toMatchObject({affected: content.length, metadataFiles: 0})
        expect(await namesOf()).toEqual([...Object.keys(FILES), ...content].sort())
    })

    notRoot('one that cannot be read stops nothing, and a folder that cannot is told of by name, and counts for none', async () => {
        putIn(lab)
        lab.write('Drums/hat.wav', 'hat')
        const [file, folder] = ['Drums/kick.wav.asd', 'Drums/PAResources'].map(name => path.join(lab.folder, name))
        fs.chmodSync(file, 0)
        fs.chmodSync(folder, 0)
        try {
            expect((await library.status()).scan).toEqual({...CLEAN, unknown: ['Drums/hat.wav']})
            expect(await doing({kind: 'record'})).toMatchObject({
                affected: 1, skipped: [], metadataFiles: LEFT_COUNT - 2, unreadableMetadataFolders: ['Drums/PAResources'],
            })
        } finally {
            fs.chmodSync(folder, 0o755)
            fs.chmodSync(file, 0o644)
        }
    })
})

describe('import', () => {
    it('leaves them out: all is held, and their number is told', async () => {
        const old = oldFolder(lab, {...FILES, ...LEFT, '.DS_Store': 'finder', 'new.wav': 'new'})
        const plan = await library.plan(importOf(old))
        expect(comparisonOf(plan)).toMatchObject({files: 4, added: ['new.wav'], unusable: [], changed: [], metadataFiles: LEFT_COUNT})
        expect(plan.sources.map(({path: name}) => name)).toEqual(['Bass/sub.wav', 'Drums/kick.wav', 'Drums/snare.wav', 'new.wav'])
        const result = await library.apply(plan)
        expect(result).toMatchObject({affected: 1, metadataFiles: LEFT_COUNT})
        expect(comparisonOf(result)).toMatchObject({allHeld: true, metadataFiles: LEFT_COUNT})
        expect(lab.isStored('warp')).toBe(false)
    })

    notRoot('reads none of them', async () => {
        const old = oldFolder(lab, {...FILES, ...LEFT})
        fs.chmodSync(path.join(old, 'Drums/._kick.wav'), 0)
        expect(await compare(library, old)).toMatchObject({files: 3, unusable: [], allHeld: true, metadataFiles: LEFT_COUNT})
    })

    it('is not upset by one that comes, goes or changes after the plan', async () => {
        const old = oldFolder(lab, {...FILES, ...LEFT, 'new.wav': 'new'})
        const plan = await library.plan(importOf(old))
        fs.rmSync(path.join(old, 'Drums/Thumbs.db'))
        fs.writeFileSync(path.join(old, 'Drums/kick.wav.asd'), 'other')
        fs.writeFileSync(path.join(old, 'new.wav.asd'), 'warp')
        expect(await library.apply(plan)).toMatchObject({affected: 1, comparison: {allHeld: true, changed: []}})
    })
})

describe('a skipped file stays, byte for byte', () => {
    beforeEach(() => putIn(lab))
    const expectLeft = () => expect(leftIn(lab.snapshot())).toEqual(LEFT)

    it('when its sample is moved, removed, brought back, and another copy is imported', async () => {
        const {change} = await doing({kind: 'move', from: 'Drums/kick.wav', to: 'Kicks/deep.wav'})
        expectLeft()
        await doing({kind: 'undo', change})
        expectLeft()
        const removed = await doing({kind: 'delete', path: 'Drums/kick.wav'})
        expectLeft()
        await doing({kind: 'undo', change: removed.change})
        expectLeft()
        await bringIn(library, oldFolder(lab, {'Drums/kick.wav.asd': 'other', 'Drums/hat.wav': 'hat'}))
        expectLeft()
        expect(lab.read('Drums/hat.wav')).toBe('hat')
    })

    it('when the last sample leaves its folder, by rm or with the whole folder; .DS_Store goes only with its folder', async () => {
        lab.write('Bass/.DS_Store', 'finder')
        lab.write('Drums/.DS_Store', 'finder')
        const moved = await doing({kind: 'move', from: 'Drums', to: 'Percussion'})
        expect(moved).toMatchObject({affected: 2, kept: []})
        expectLeft()
        expect(lab.has('Drums/kick.wav')).toBe(false)
        expect(lab.has('Drums/.DS_Store')).toBe(true)
        expect(lab.has('Percussion/kick.wav.asd')).toBe(false)
        await doing({kind: 'delete', path: 'Bass'})
        expect(lab.has('Bass')).toBe(false)
        expect(await library.status()).toMatchObject({scan: CLEAN, waiting: []})
    })

    it('when it is all that is left in a folder', async () => {
        lab.write('Bass/sub.wav.asd', 'warp')
        lab.write('Bass/.DS_Store', 'finder')
        const {change} = await doing({kind: 'move', from: 'Bass/sub.wav', to: 'sub.wav'})
        expect(lab.read('Bass/sub.wav.asd')).toBe('warp')
        await doing({kind: 'undo', change})
        expect([lab.read('Bass/sub.wav'), lab.read('Bass/sub.wav.asd')]).toEqual(['sub', 'warp'])
        expectLeft()
    })

    it('when a sample would need its place, which is refused before anything is recorded', async () => {
        const head = (await library.status()).head
        await doing({kind: 'move', from: 'Drums/snare.wav', to: 'snare.wav'})
        expect(await refusal(library.plan({kind: 'move', from: 'Drums/kick.wav', to: 'Drums'}))).toMatchObject({code: 'PATH_TAKEN'})
        expect((await library.status()).head).not.toBe(head)
        expectLeft()
    })
})

describe('a sample that is recorded under a name on the list', () => {
    const [ASD, INSIDE]: readonly LibraryPath[] = ['Drums/Kick.asd', 'Drums/PAResources/Deep/snare.wav']
    beforeEach(async () => {
        await recordAs(lab, 'Drums/kick.wav', ASD)
        await recordAs(lab, 'Drums/snare.wav', INSIDE)
        await library.finishPending()
        putIn(lab)
        lab.write('Drums/PAResources/Deep/other.png', 'art')
    })
    const LEFT_NOW = LEFT_COUNT + 1

    it('is in the folder, and status and check find nothing wrong', async () => {
        expect([lab.read(ASD), lab.read(INSIDE)]).toEqual(['kick', 'snare'])
        expect(await library.status()).toMatchObject({scan: CLEAN, waiting: [], pending: false})
        expect(await library.check()).toMatchObject({ok: true, edited: [], absent: [], waiting: []})
    })

    it('is edited, missed when it is gone, and put back; what else is in that folder is skipped', async () => {
        lab.write(ASD, 'edited')
        lab.write(INSIDE, 'edited too')
        expect((await library.status()).scan.edited.map(({path: name}) => name).sort()).toEqual([ASD, INSIDE])
        expect((await library.check()).edited).toEqual([ASD, INSIDE])
        const {change, ...result} = await doing({kind: 'record'})
        expect(result).toMatchObject({affected: 2, metadataFiles: LEFT_NOW})
        await doing({kind: 'undo', change})
        expect([lab.read(ASD), lab.read(INSIDE)]).toEqual(['kick', 'snare'])
        lab.remove(ASD)
        expect((await library.status()).scan.missing).toEqual([ASD])
        const moved = await doing({kind: 'move', from: 'Bass/sub.wav', to: 'sub.wav'})
        expect(lab.read(ASD)).toBe('kick')
        await doing({kind: 'undo', change: moved.change})
        expect(await namesOf()).toEqual(['Bass/sub.wav', ASD, INSIDE])
    })

    it('is found by another letter case on the disk', async () => {
        fs.renameSync(path.join(lab.folder, ASD), path.join(lab.folder, 'Drums/x'))
        fs.renameSync(path.join(lab.folder, 'Drums/x'), path.join(lab.folder, 'Drums/KICK.ASD'))
        expect((await library.status()).scan).toEqual(CLEAN)
    })

    it('is found when the note of what was written is lost', async () => {
        lab.write(ASD, 'edited')
        fs.rmSync(stateOf(lab))
        expect((await library.status()).scan).toMatchObject({missing: [], unknown: [], edited: [{path: ASD}]})
        expect(await library.finishPending()).toMatchObject({missing: []})
        expect([lab.read(ASD), lab.read(INSIDE)]).toEqual(['edited', 'snare'])
    })

    it('can be moved, deleted and undone, and only its own file goes', async () => {
        const moved = await doing({kind: 'move', from: ASD, to: 'Drums/kick.wav'})
        expect([lab.has(ASD), lab.read('Drums/kick.wav')]).toEqual([false, 'kick'])
        await doing({kind: 'undo', change: moved.change})
        expect(lab.read(ASD)).toBe('kick')
        await doing({kind: 'delete', path: 'Drums'})
        expect([lab.has(ASD), lab.has(INSIDE)]).toEqual([false, false])
        expect(leftIn(lab.snapshot())).toEqual(LEFT)
        expect(lab.read('Drums/PAResources/Deep/other.png')).toBe('art')
        expect(await library.status()).toMatchObject({scan: CLEAN, waiting: []})
    })

    it('does not come back over a skipped file that has taken its place since', async () => {
        const {change} = await doing({kind: 'move', from: ASD, to: 'Drums/kick.wav'})
        lab.write(ASD, 'of the owner')
        expect(await doing({kind: 'undo', change})).toMatchObject({affected: 0, skipped: [{path: 'Drums/kick.wav', reason: 'path-taken'}]})
        expect([lab.read(ASD), lab.read('Drums/kick.wav')]).toEqual(['of the owner', 'kick'])
        expect(await library.status()).toMatchObject({scan: CLEAN, waiting: [], inTheWay: []})
    })
})

describe('a history from another machine with such a name', () => {
    let twin: LibraryLab
    beforeEach(() => twin = createTwin(lab))
    afterEach(() => twin.cleanUp())

    it('is accepted and shown in the folder', async () => {
        await recordAs(twin, 'Drums/kick.wav', 'Drums/kick.asd')
        await recordAs(twin, 'Bass/sub.wav', 'PAResources/sub.wav')
        expect(await pull(lab, twin)).toMatchObject({kept: [], missing: []})
        expect(lab.snapshot()).toEqual({'Drums/kick.asd': 'kick', 'Drums/snare.wav': 'snare', 'PAResources/sub.wav': 'sub'})
        expect(await library.status()).toMatchObject({scan: CLEAN, waiting: [], pending: false})
    })

    it.each<[string, LibraryPath, LibraryPath]>([
        ['at its path', 'Drums/kick.asd', 'Drums/kick.asd'], ['in another letter case', 'Drums/kick.asd', 'Drums/KICK.asd'],
        ['where it needs a folder', 'Drums/x.asd/kick.wav', 'Drums/x.asd'], ['in a folder that has its name', 'PAResources', 'PAResources/a.png'],
        ['in a skipped folder', 'PAResources/kick.wav', 'PAResources/kick.wav'],
    ])('never takes the place of a file of the owner that is skipped here, %s', async (_, wanted, own) => {
        lab.write(own, 'of the owner')
        await recordAs(twin, 'Drums/kick.wav', wanted)
        expect((await pull(lab, twin)).kept).toEqual([wanted])
        expect(lab.snapshot()[own]).toBe('of the owner')
        // As any file of the owner's that is where a sample belongs.
        const {inTheWay, waiting} = await library.status()
        expect(inTheWay).toEqual([{path: own, samples: [wanted]}])
        expect(waiting).toEqual([wanted])
        expect(await library.plan({kind: 'record'})).toMatchObject({ingests: [], skipped: [{path: own, reason: 'sample-there'}]})
        lab.remove(own)
        if (own !== wanted && own.startsWith(`${wanted}/`)) {
            fs.rmdirSync(path.join(lab.folder, wanted))
        }
        await library.finishPending()
        expect(lab.read(wanted)).toBe('kick')
        expect(await library.status()).toMatchObject({scan: CLEAN, waiting: [], inTheWay: []})
    })
})

describe('naming a skipped file outright', () => {
    const REFUSED = {code: 'BAD_PATH', message: expect.stringMatching(/other programs leave/)}

    it('is refused by add, with the reason; also a folder, and a place in one', async () => {
        const [asd, art, good] = ['kick.wav.asd', 'PAResources/a.png', 'good.wav'].map(name => lab.writeOutside(name, name))
        const plan = (sources: readonly string[], into = '') => refusal(library.plan({kind: 'add', sources, into}))
        expect(await plan([good, asd])).toMatchObject({...REFUSED, details: [asd]})
        expect(await plan([path.dirname(art)])).toMatchObject({...REFUSED, details: [path.dirname(art)]})
        expect(await plan([good], 'Drums/paresources')).toMatchObject(REFUSED)
        expect(await doing({kind: 'add', sources: [good], into: 'Loops.asd'})).toMatchObject({affected: 1})
    })

    it('is refused by mv, unless the name is there already', async () => {
        for (const to of ['Drums/kick.wav.asd', 'Thumbs.db', 'ableton project info/kick.wav']) {
            expect({to, ...await refusal(library.plan({kind: 'move', from: 'Drums/kick.wav', to}))}).toMatchObject({to, code: 'BAD_PATH'})
        }
        expect(await refusal(library.plan({kind: 'move', from: 'Drums', to: 'PAResources'}))).toMatchObject(REFUSED)
        await recordAs(lab, 'Drums/kick.wav', 'Drums/PAResources/kick.asd')
        await doing({kind: 'move', from: 'Drums/PAResources/kick.asd', to: 'Drums/PAResources/kick.wav'})
        await doing({kind: 'move', from: 'Drums', to: 'Percussion'})
        expect(await namesOf()).toEqual(['Bass/sub.wav', 'Percussion/PAResources/kick.wav', 'Percussion/snare.wav'])
    })

    it('is allowed by mv only from a name on the list: no move brings a file under the list, also none of a folder', async () => {
        const refusedFor = async (from: LibraryPath, to: LibraryPath): Promise<void> =>
            expect({from, error: await refusal(library.plan({kind: 'move', from, to}))}).toMatchObject({from, error: {...REFUSED, details: [to]}})
        await recordAs(lab, 'Drums/kick.wav', 'Drums/kick.asd')
        await recordAs(lab, 'Bass/sub.wav', 'Bass/PAResources/sub.wav')
        await recordAs(lab, 'Drums/snare.wav', 'Loops.asd/snare.wav')
        await library.finishPending()
        // The names in these folders are on the list, or the folder's would be if it were a file, but not the folder itself.
        for (const from of ['Drums', 'Bass', 'Loops.asd']) {
            await refusedFor(from, 'PAResources')
            await refusedFor(from, 'New/Ableton Project Info/Deep')
        }
        await refusedFor('Loops.asd/snare.wav', 'Loops.asd')
        await refusedFor('Loops.asd/snare.wav', 'Loops.asd/snare.asd')
        for (const [from, to] of [['Drums/kick.asd', 'Drums/deep.reapeaks'], ['Bass/PAResources', 'Art/PAResources'], ['Loops.asd', 'More.asd']]) {
            expect(await doing({kind: 'move', from, to})).toMatchObject({affected: 1, kept: []})
        }
        expect(await namesOf()).toEqual(['Art/PAResources/sub.wav', 'Drums/deep.reapeaks', 'More.asd/snare.wav'])
        await doing({kind: 'move', from: 'Drums/deep.reapeaks', to: 'Drums/deep.wav'})
        await refusedFor('Drums/deep.wav', 'Drums/deep.reapeaks')
    })

    it('is refused by record, with the reason; also a folder with nothing else in it', async () => {
        putIn(lab)
        for (const name of ['Drums/kick.wav.asd', 'drums/KICK.wav.asd', 'Drums/PAResources/image/a.png', 'Drums/PAResources']) {
            const {code} = await refusal(library.plan({kind: 'record', paths: [name]}))
            expect({name, code}).toEqual({name, code: 'BAD_PATH'})
        }
        expect(await refusal(library.plan({kind: 'record', paths: ['Drums/Thumbs.db']}))).toMatchObject(REFUSED)
        expect(await refusal(library.plan({kind: 'record', paths: ['Drums/none.asd']}))).toMatchObject({code: 'NOT_FOUND'})
    })
})
