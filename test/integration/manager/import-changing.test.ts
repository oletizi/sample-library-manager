/** An older copy that changes, or goes away, while an import is at work. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SampleLibrary} from "@/manager/sample-library"
import {ImportProgress, OnImportProgress} from "@/manager/types"
import {alterSecretly, comparisonOf, importOf, oldFolder} from "./import-lab"
import {createLibraryLab, LibraryLab, listed, refusal, runner} from "./library-lab"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}

let lab: LibraryLab
let library: SampleLibrary
let old: string
beforeEach(async () => {
    lab = createLibraryLab()
    library = await lab.init(FILES)
    old = oldFolder(lab, FILES)
})
afterEach(() => lab.cleanUp())

type Moment = (step: ImportProgress) => boolean

const listing = (folder: string): Moment => step => step.kind === 'listed' && step.folder === folder
/** When the last of them has been read. */
const allRead = (what: 'older copy' | 'stored audio'): Moment => step => step.kind === 'read' && step.what === what && step.files === step.ofFiles

/** Acts once, at the first such moment for which it is armed. */
function acting(moment: Moment, act: () => void, isArmed: () => boolean = () => true): {onProgress: OnImportProgress; hasActed: () => boolean} {
    let hasActed = false
    return {
        hasActed: () => hasActed,
        onProgress: step => {
            if (!hasActed && isArmed() && moment(step)) {
                hasActed = true
                act()
            }
        },
    }
}

const at = (name: string): string => path.join(old, name)

/** What happens, when, and which names are told. */
const CHANGES: readonly (readonly [string, Moment, () => void, readonly string[]])[] = [
    ['a file that was read is edited, its size and date kept', allRead('older copy'), () => alterSecretly(at('Drums/kick.wav'), 'KICK'), ['Drums/kick.wav']],
    ['a file that was read is edited while the stored audio is read', allRead('stored audio'), () => fs.writeFileSync(at('Bass/sub.wav'), 'new sub'), ['Bass/sub.wav']],
    ['a file comes', allRead('stored audio'), () => fs.writeFileSync(at('Drums/new.wav'), 'new'), ['Drums/new.wav']],
    ['a file goes', allRead('stored audio'), () => fs.rmSync(at('Drums/kick.wav')), ['Drums/kick.wav']],
    ['a file goes just after it was listed', listing('Drums'), () => fs.rmSync(at('Drums/kick.wav')), ['Drums/kick.wav']],
    ['a folder is renamed after the one that it is in was listed', listing(''), () => fs.renameSync(at('Drums'), at('Kit')),
        ['Drums', 'Kit/kick.wav', 'Kit/snare.wav']],
    ['a folder goes after the one that it is in was listed', listing(''), () => fs.rmSync(at('Drums'), {recursive: true}), ['Drums']],
    ['a link comes', allRead('stored audio'), () => fs.symlinkSync('nowhere', at('link')), ['link']],
]

describe('what changes makes allHeld false, and is told by name', () => {
    it.each(CHANGES)('in a preview: %s', async (_, moment, act, names) => {
        const {onProgress, hasActed} = acting(moment, act)
        const {comparison} = await library.plan(importOf(old), onProgress)
        expect(hasActed()).toBe(true)
        expect(comparison).toMatchObject({changed: names, allHeld: false})
    })

    it.each(CHANGES)('in the comparison after an import: %s', async (_, moment, act, names) => {
        let isStored = false
        const {onProgress, hasActed} = acting(moment, act, () => isStored)
        const watched = await lab.open({onStep: step => void (isStored ||= step === 'stored')})
        const {comparison} = await watched.apply(await watched.plan(importOf(old)), onProgress)
        expect(hasActed()).toBe(true)
        expect(comparison).toMatchObject({changed: names, allHeld: false})
    })

    it('and what is no file, or is ignored, does not', async () => {
        const {onProgress, hasActed} = acting(allRead('stored audio'), () => {
            fs.mkdirSync(at('Empty'))
            fs.writeFileSync(at('.DS_Store'), 'x')
        })
        expect((await library.plan(importOf(old), onProgress)).comparison).toMatchObject({changed: [], allHeld: true, files: 3})
        expect(hasActed()).toBe(true)
    })
})

it('a file that a link takes the place of before it is read is not read through that', async () => {
    // More than are read at once, so that the last one is still to be read.
    const many = oldFolder(lab, Object.fromEntries(Array.from({length: 30}, (_, i) => [`${100 + i}.wav`, 'kick'])), 'many')
    const last = path.join(many, '129.wav')
    const {onProgress, hasActed} = acting(step => step.kind === 'read', () => {
        fs.rmSync(last)
        fs.symlinkSync(at('Drums/snare.wav'), last)
    })
    const {comparison, sources} = await library.plan(importOf(many), onProgress)
    expect(hasActed()).toBe(true)
    expect(comparison).toMatchObject({files: 29, unusable: ['129.wav'], allHeld: false})
    expect(sources.map(file => file.path)).not.toContain('129.wav')
})

it('a folder that a file takes the place of while it is listed is told, and not as an unknown error', async () => {
    const {onProgress, hasActed} = acting(listing(''), () => {
        fs.rmSync(at('Drums'), {recursive: true})
        fs.writeFileSync(at('Drums'), 'x')
    })
    expect(await refusal(library.plan(importOf(old), onProgress))).toMatchObject({code: 'STALE_PLAN', details: [old]})
    expect(hasActed()).toBe(true)
})

describe('an older copy that goes away', () => {
    const goAway = (): void => fs.renameSync(old, `${old} away`)

    it.each([['once its top was listed', listing('')], ['once all was read', allRead('stored audio')]])('%s, is told to be gone', async (_, moment) => {
        const {onProgress, hasActed} = acting(moment, goAway)
        expect(await refusal(library.plan(importOf(old), onProgress)))
            .toMatchObject({code: 'FOLDER_UNAVAILABLE', details: [old], message: expect.not.stringContaining('sample folder')})
        expect(hasActed()).toBe(true)
    })

    it('in the comparison after an import, leaves that out', async () => {
        let isStored = false
        const {onProgress, hasActed} = acting(listing(''), goAway, () => isStored)
        const watched = await lab.open({onStep: step => void (isStored ||= step === 'stored')})
        const result = await watched.apply(await watched.plan(importOf(old)), onProgress)
        expect(hasActed()).toBe(true)
        expect(result).toMatchObject({comparison: null, notCompared: expect.stringContaining(old)})
    })
})

it('a comparison that fails for another reason after the change was recorded is no failure of the import', async () => {
    fs.writeFileSync(at('new.wav'), 'new')
    let isRecorded = false
    const watched = await lab.open({onStep: step => void (isRecorded ||= step === 'committed')})
    const {onProgress, hasActed} = acting(listing(''), () => {
        throw new Error('the share was dropped')
    }, () => isRecorded)
    const result = await watched.apply(await watched.plan(importOf(old)), onProgress)
    expect(hasActed()).toBe(true)
    expect(result).toMatchObject({affected: 1, kept: [], missing: [], comparison: null, notCompared: 'the share was dropped'})
    expect(lab.read('new.wav')).toBe('new')
    expect(await library.status()).toMatchObject({pending: false, waiting: []})
})

describe('a file that vanishes just before it is copied is STALE_PLAN, and nothing is recorded', () => {
    const vanish = (): void => fs.rmSync(at('new.wav'), {force: true})

    /** Removes it when the program that copies is started. */
    const removing: CommandRunner = {
        run: (...run) => {
            if (run[1].includes(at('new.wav'))) {
                vanish()
            }
            return runner.run(...run)
        },
    }

    it.each([
        ['when the copy is made', {runner: removing}],
        ['before its disk is looked up', {freeBytes: async () => {
            vanish()
            return 2 ** 40
        }}],
    ])('%s', async (_, deps) => {
        fs.writeFileSync(at('new.wav'), 'new')
        const plan = await library.plan(importOf(old))
        const {head} = await library.status()
        expect(await refusal((await lab.open(deps)).apply(plan))).toMatchObject({code: 'STALE_PLAN', details: ['new.wav']})
        expect(fs.existsSync(at('new.wav'))).toBe(false)
        expect((await library.status()).head).toBe(head)
        expect(Object.keys(await listed(library)).sort()).toEqual(Object.keys(FILES).sort())
    })
})

describe('an older copy without files', () => {
    it.each([['nothing', {}], ['only what is ignored', {'.DS_Store': 'x'}]])('that has %s is not all held, and an import of it does nothing', async (_, files) => {
        const empty = oldFolder(lab, files, 'empty')
        const plan = await library.plan(importOf(empty))
        expect(comparisonOf(plan)).toMatchObject({files: 0, unusable: [], changed: [], notHeld: [], allHeld: false})
        const result = await library.apply(plan)
        expect(result).toMatchObject({change: plan.expectedHead, affected: 0, comparison: {files: 0, allHeld: false}})
        expect(lab.snapshot()).toEqual(FILES)
    })
})

it('tells how many files of how many it has read, of the older copy and of the stored audio', async () => {
    const steps: ImportProgress[] = []
    await library.plan(importOf(old), step => steps.push(step))
    for (const what of ['older copy', 'stored audio'] as const) {
        expect(steps.filter(step => step.kind === 'read' && step.what === what))
            .toEqual([1, 2, 3].map(files => ({kind: 'read', what, files, ofFiles: 3})))
    }
})
