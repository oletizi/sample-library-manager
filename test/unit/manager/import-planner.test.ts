import {ImportInput, planImport} from "@/manager/import-planner"
import {FolderScan} from "@/manager/folder-scanner"
import {DraftPlan} from "@/manager/planner"
import {NO_METADATA} from "@/manager/skipped-files"
import {Comparison, FolderChoice, ImportChoice, LibraryPath, SampleRecord} from "@/manager/types"
import {edit, hash, inputOf, sample, thrown, uuid} from "./plan-fixtures"

/** Files of the older copy: each is its path and the number of its content. Folders above them are there too. */
type Files = readonly (readonly [LibraryPath, number])[]
type Options = Partial<Pick<ImportInput, 'unusable' | 'changed' | 'isArchive' | 'inOtherArchives'>> & {
    readonly scan?: Partial<FolderScan>
    /** Contents that a sample had once, by the number of the sample. */
    readonly past?: Record<number, readonly number[]>
    /** The contents that are not in the store. All others are. */
    readonly lacking?: readonly number[]
}

const choose = (choice: ImportChoice, ...folders: LibraryPath[]): FolderChoice[] => folders.map(folder => ({folder, choice}))

function input(records: readonly SampleRecord[], files: Files, options: Options = {}): ImportInput {
    const {past = {}, lacking = [], unusable = [], changed = [], isArchive = false, inOtherArchives = null, scan = {}} = options
    const folders = files.flatMap(([name]) => name.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/')))
    const versions = new Map(records.map(({id, content}) => [id, new Set([content.hash])]))
    for (const [n, contents] of Object.entries(past)) {
        contents.forEach(content => versions.get(uuid(Number(n)))?.add(hash(content)))
    }
    return {
        ...inputOf(records, scan), versions, unusable, changed, isArchive, inOtherArchives, archivedLists: [], metadata: NO_METADATA,
        folders: [...new Set([...folders, 'Empty'])],
        files: files.map(([path, content], index) => ({
            path, source: `/old/${index}`, content: {hash: hash(content), size: content}, seen: {size: content, mtimeMs: 1},
        })),
        held: new Set(files.map(([, content]) => content).filter(content => !lacking.includes(content)).map(hash)),
    }
}

function plan(records: readonly SampleRecord[], files: Files, choices: readonly FolderChoice[] = [], options: Options = {}): DraftPlan {
    return planImport({kind: 'import', source: '/old', choices}, input(records, files, options))
}

function compared({comparison}: DraftPlan): Comparison {
    if (comparison === null) {
        throw new Error('There is no comparison')
    }
    return comparison
}

/** What the plan has the library do: moves as "from -> to", and new samples as "+ path". */
const effect = ({deltas, ingests}: DraftPlan): string[] =>
    [...deltas.map(({before, after}) => `${before?.path} -> ${after.path}`), ...ingests.map(({record}) => `+ ${record.path}`)]
const groupsOf = (found: DraftPlan): string[] => compared(found).elsewhere
    .map(({folder, choice, files}) => `${folder || '.'} ${choice ?? 'open'}: ${files.map(file => file.path).join(', ')}`)
const nothing = {older: [], added: [], besides: [], elsewhere: [], unusable: [], changed: [], isArchive: false, notInOtherArchives: null,
    ...NO_METADATA, archivedLists: []}

describe('what a file is', () => {
    it('that content live at that path: same', () => {
        const found = plan([sample(1, 'Drums/kick.wav')], [['drums/KICK.wav', 1]])
        expect(compared(found)).toEqual({...nothing, files: 1, same: 1, notHeld: [], allHeld: true, notArchived: null})
        expect(effect(found)).toEqual([])
    })

    it('a live sample at that path that once had that content: older', () => {
        const found = plan([sample(1, 'k.wav', 2)], [['k.wav', 1]], [], {past: {1: [1]}})
        expect(compared(found)).toMatchObject({...nothing, same: 0, older: ['k.wav'], allHeld: true})
        expect(effect(found)).toEqual([])
    })

    it.each(['k (other version).wav', 'k (other version 2).wav', 'K (Other Version 31).wav'])('that content live at %s: same', name => {
        const found = plan([sample(1, 'k.wav', 2), sample(2, name, 1)], [['k.wav', 1]])
        expect(compared(found)).toMatchObject({...nothing, same: 1})
    })

    it.each(['k (other version 1).wav', 'k (other version) 2.wav', 'k (other version 02).wav', 'k (edited copy).wav', 'In/k (other version).wav'])(
        'that content live at %s, a name that no import gives there: elsewhere', name => {
            expect(groupsOf(plan([sample(1, 'k.wav', 2), sample(2, name, 1)], [['k.wav', 1]]))).toEqual(['. open: k.wav'])
        })

    it('that content live at other paths, or only in its past: elsewhere, and the choice is still to be made', () => {
        const records = [sample(1, 'New/b.wav', 1), sample(2, 'New/a.wav', 1), sample(3, 'gone.wav', 3, true), sample(4, 'x.wav', 5)]
        const found = plan(records, [['Old/k.wav', 1], ['Old/l.wav', 3], ['Old/m.wav', 4]], [], {past: {4: [4]}})
        expect(compared(found)).toMatchObject({...nothing, elsewhere: [{
            folder: 'Old', choice: null, files: [
                {path: 'Old/k.wav', at: ['New/a.wav', 'New/b.wav'], noMove: null},
                {path: 'Old/l.wav', at: [], noMove: 'no-sample-left'}, {path: 'Old/m.wav', at: [], noMove: 'no-sample-left'},
            ],
        }]})
        expect(effect(found)).toEqual([])
    })

    it('content that the library never had: added', () => {
        const found = plan([sample(1, 'k.wav')], [['Hats/open.wav', 7], ['Hats/same.wav', 7]], [], {lacking: [7]})
        expect(compared(found)).toMatchObject(
            {...nothing, added: ['Hats/open.wav', 'Hats/same.wav'], notHeld: ['Hats/open.wav', 'Hats/same.wav'], allHeld: false})
        expect(found.ingests).toEqual([
            {source: '/old/0', record: {id: uuid(1000), path: 'Hats/open.wav', deleted: false}},
            {source: '/old/1', record: {id: uuid(1001), path: 'Hats/same.wav', deleted: false}}])
        expect(found.meta).toMatchObject({kind: 'add', summary: 'Import 2 samples, from an older copy'})
    })
})

describe('choices', () => {
    const LIBRARY = [sample(1, 'New/k.wav', 1)]

    it('moved: the sample goes where the file is, by the first path, each sample once', () => {
        const found = plan([sample(1, 'Z/2.wav', 1), sample(2, 'Z/1.wav', 1)], [['A/a.wav', 1], ['A/b.wav', 1]], choose('moved', 'A'))
        expect(effect(found)).toEqual(['Z/1.wav -> A/a.wav', 'Z/2.wav -> A/b.wav'])
        expect(found.meta.summary).toBe('Move 2 samples, as in an older copy')
    })

    it('copies: a new sample at the path of the file, or beside what is there', () => {
        const found = plan([...LIBRARY, sample(2, 'Old/l.wav', 2)], [['Old/k.wav', 1], ['Old/l.wav', 1]], choose('copies', 'Old'))
        expect(effect(found)).toEqual(['+ Old/k.wav', '+ Old/l (other version).wav'])
        expect(compared(found)).toMatchObject({added: [], besides: [{path: 'Old/l.wav', as: 'Old/l (other version).wav'}]})
        expect(groupsOf(found)).toEqual(['Old copies: Old/k.wav, Old/l.wav'])
    })

    it('leave: nothing is recorded, and it is asked again by the next import', () => {
        const found = plan(LIBRARY, [['Old/k.wav', 1]], choose('leave', 'Old'))
        expect([effect(found), groupsOf(found)]).toEqual([[], ['Old leave: Old/k.wav']])
        expect(groupsOf(plan(LIBRARY, [['Old/k.wav', 1]]))).toEqual(['Old open: Old/k.wav'])
    })

    it('a choice for a folder holds for what is below it, and one for a deeper folder wins there', () => {
        const records = [sample(1, 'x.wav', 1), sample(2, 'y.wav', 2), sample(3, 'z.wav', 3)]
        const files: Files = [['A/k.wav', 1], ['A/B/k.wav', 2], ['A/B/C/k.wav', 3]]
        const choices = [...choose('leave', ''), ...choose('copies', 'a/b'), ...choose('moved', 'A/B/C')]
        for (const given of [choices, [...choices].reverse()]) {
            expect(groupsOf(plan(records, files, given)))
                .toEqual(['A/B/C moved: A/B/C/k.wav', 'A/B copies: A/B/k.wav', 'A leave: A/k.wav'])
        }
        expect(effect(plan(records, files, choose('moved', '')))).toHaveLength(3)
        // Of two folders above, the nearer one.
        expect(groupsOf(plan(records, [['A/B/C/k.wav', 3]], [...choose('leave', 'A'), ...choose('copies', 'A/B')])))
            .toEqual(['A/B/C copies: A/B/C/k.wav'])
    })

    it('a choice for a folder that is not in the source, or that contradicts another, is refused and named', () => {
        const refused = (...choices: FolderChoice[]) => thrown(() => plan(LIBRARY, [['Old/k.wav', 1]], choices))
        for (const folder of ['Nowhere', 'Old/k.wav', '../Old', 'Old/']) {
            expect(refused(...choose('leave', folder))).toMatchObject({code: 'BAD_CHOICE', details: [folder]})
        }
        expect(refused(...choose('copies', 'Old'), ...choose('leave', 'OLD'))).toMatchObject({code: 'BAD_CHOICE', details: ['OLD']})
        expect(refused(...choose('leave', 'Old'), ...choose('moved', 'Old'), ...choose('copies', 'Old')).code).toBe('BAD_CHOICE')
    })

    it('a choice for a folder with nothing to choose, and the same one twice, are accepted', () => {
        const found = plan(LIBRARY, [['Old/k.wav', 1]], [...choose('moved', 'Empty'), ...choose('leave', 'Old', 'Old')])
        expect(groupsOf(found)).toEqual(['Old leave: Old/k.wav'])
    })
})

describe('moved together with another choice', () => {
    /** The older copy has one sound twice in A, the library has it once. */
    const RECORDS = [sample(1, 'Z/a.wav', 1), sample(2, 'Z/c.wav', 2)]
    const FILES: Files = [['A/a.wav', 1], ['A/b.wav', 1], ['A/c.wav', 2]]
    const MOVES = ['Z/a.wav -> A/a.wav', 'Z/c.wav -> A/c.wav']

    it('with moved alone, the double is left over, and the comparison tells why', () => {
        const found = plan(RECORDS, FILES, choose('moved', 'A'))
        expect(groupsOf(found)).toEqual(['A moved: A/a.wav, A/c.wav', 'A open: A/b.wav'])
        expect(compared(found).elsewhere[1].files).toEqual([{path: 'A/b.wav', at: ['Z/a.wav'], noMove: 'no-sample-left'}])
    })

    it.each([['copies', [...MOVES, '+ A/b.wav']], ['leave', MOVES]] as const)('and %s, in either order: that holds for the rest', (rest, wanted) => {
        const both = [...choose('moved', 'A'), ...choose(rest, 'A')]
        for (const choices of [both, [...both].reverse()]) {
            const found = plan(RECORDS, FILES, choices)
            expect(effect(found)).toEqual(wanted)
            expect(groupsOf(found)).toEqual([`A moved: A/a.wav, A/c.wav`, `A ${rest}: A/b.wav`])
        }
    })

    it('a move that is dropped, as something stays at its path, gets the other choice', () => {
        const records = [sample(1, 'Z/k.wav', 1), sample(2, 'A/k.wav', 9)]
        const files: Files = [['A/k.wav', 1]]
        const alone = plan(records, files, choose('moved', 'A'))
        expect(compared(alone).elsewhere).toEqual(
            [{folder: 'A', choice: null, files: [{path: 'A/k.wav', at: ['Z/k.wav'], noMove: 'place-taken'}]}])
        expect(effect(plan(records, files, [...choose('moved', 'A'), ...choose('copies', 'A')]))).toEqual(['+ A/k (other version).wav'])
        expect(effect(plan(records, files, [...choose('moved', 'A'), ...choose('leave', 'A')]))).toEqual([])
    })

    it('the deepest folder that is named decides alone: what is left over there does not get the choice of a folder above', () => {
        const files: Files = [['A/x.wav', 2], ['A/B/a.wav', 1], ['A/B/b.wav', 1]]
        expect(groupsOf(plan(RECORDS, files, [...choose('leave', 'A'), ...choose('moved', 'A/B')])))
            .toEqual(['A/B moved: A/B/a.wav', 'A/B open: A/B/b.wav', 'A leave: A/x.wav'])
    })
})

describe('moves', () => {
    it('two copies of one sound in the source, one of them where the library has it: the other is no move', () => {
        const found = plan([sample(1, 'A/k.wav', 1)], [['A/k.wav', 1], ['A/again.wav', 1]], choose('moved', 'A'))
        expect(effect(found)).toEqual([])
        expect(compared(found)).toMatchObject({same: 1, elsewhere: [{choice: null, files: [{path: 'A/again.wav', noMove: 'no-sample-left'}]}]})
    })

    it('swapped names are two moves, and a ring of three is three', () => {
        const swap = plan([sample(1, 'a.wav', 1), sample(2, 'b.wav', 2)], [['a.wav', 2], ['b.wav', 1]], choose('moved', ''))
        expect(effect(swap)).toEqual(['b.wav -> a.wav', 'a.wav -> b.wav'])
        const ring = plan([sample(1, 'a.wav', 1), sample(2, 'b.wav', 2), sample(3, 'c.wav', 3)],
            [['a.wav', 2], ['b.wav', 3], ['c.wav', 1]], choose('moved', ''))
        expect(effect(ring)).toEqual(['b.wav -> a.wav', 'c.wav -> b.wav', 'a.wav -> c.wav'])
    })

    it('swapped names where only one of the two folders is given as moved: neither moves, and the first stays undecided', () => {
        const records = [sample(1, 'A/k.wav', 1), sample(2, 'B/k.wav', 2)]
        const files: Files = [['A/k.wav', 2], ['B/k.wav', 1]]
        const found = plan(records, files, choose('moved', 'A'))
        expect([effect(found), groupsOf(found)]).toEqual([[], ['A open: A/k.wav', 'B open: B/k.wav']])
        // Both would move if B were given too.
        expect(compared(found).elsewhere.flatMap(group => group.files.map(file => file.noMove))).toEqual([null, null])
        expect(effect(plan(records, files, choose('moved', 'A', 'B')))).toHaveLength(2)
    })

    it('a dropped move keeps its own place taken, which drops the next one, to the end of the chain', () => {
        // Each wants the place of the one before, and the first wants that of a sample that stays.
        const n = 6
        const inOrder = Array.from({length: n + 1}, (_, i) => `${i}.wav`)
        // Files are taken in order of path, so the chain has to be followed from its first end and from its last.
        for (const names of [inOrder, [...inOrder].reverse()]) {
            const records = [sample(100, names[0], 100), ...Array.from({length: n}, (_, i) => sample(i + 1, names[i + 1]))]
            const files: Files = Array.from({length: n}, (_, i) => [names[i], i + 1])
            const found = plan(records, files, choose('moved', ''))
            expect(effect(found)).toEqual([])
            expect(compared(found).elsewhere[0].files.map(file => file.noMove)).toEqual(Array(n).fill('place-taken'))
        }
    })

    it('a new sound at a path that a move leaves free is added there, not beside it', () => {
        const found = plan([sample(1, 'New/k.wav', 1)], [['Old/k.wav', 1], ['New/k.wav', 5]], choose('moved', 'Old'))
        expect(effect(found)).toEqual(['New/k.wav -> Old/k.wav', '+ New/k.wav'])
        expect(compared(found)).toMatchObject({added: ['New/k.wav'], besides: []})
        expect(found.meta.summary).toBe('Import 1 sample and move 1, from an older copy')
    })

    it('a move onto a sample that stays is not offered; copies puts the file beside it', () => {
        const records = [sample(1, 'New/k.wav', 1), sample(2, 'Old/k.wav', 9)]
        expect(compared(plan(records, [['Old/k.wav', 1]])).elsewhere[0].files[0].noMove).toBe('place-taken')
        expect(effect(plan(records, [['Old/k.wav', 1]], choose('copies', '')))).toEqual(['+ Old/k (other version).wav'])
    })

    it('is dropped where a file that is not recorded is, or where a folder is a file', () => {
        const records = [sample(1, 'New/k.wav', 1), sample(2, 'New/l.wav', 2), sample(3, 'Old/sub', 3)]
        const found = plan(records, [['Old/k.wav', 1], ['Old/sub/l.wav', 2]], choose('moved', ''), {scan: {unknown: ['Old/K.wav']}})
        expect(effect(found)).toEqual([])
        expect(compared(found).elsewhere.flatMap(({files}) => files).map(file => file.noMove)).toEqual(['place-taken', 'place-taken'])
    })

    it('an edit that is not recorded goes along with its sample, and is in the way of others if that stays', () => {
        const scan = {edited: [edit(1, 'a.wav')]}
        const records = [sample(1, 'a.wav', 1), sample(2, 'b.wav', 2)]
        expect(effect(plan(records, [['a.wav', 2], ['b.wav', 1]], choose('moved', ''), {scan}))).toHaveLength(2)
        expect(effect(plan([sample(1, 'x.wav', 1), records[1]], [['a.wav', 2]], choose('moved', ''), {scan}))).toEqual([])
    })
})

describe('places', () => {
    it('another sound at the path of a sample goes beside it, with the first number that is free', () => {
        const records = [sample(1, 'k.wav', 1), sample(2, 'k (other version).wav', 2)]
        const found = plan(records, [['k.wav', 5]], [], {scan: {unknown: ['K (other version 2).wav']}})
        expect(effect(found)).toEqual(['+ k (other version 3).wav'])
        expect(compared(found)).toMatchObject({added: [], besides: [{path: 'k.wav', as: 'k (other version 3).wav'}]})
    })

    it('two spellings of one path in the source: the later one goes beside the first, whichever is listed first', () => {
        for (const files of [[['Kick.wav', 1], ['kick.wav', 2]], [['kick.wav', 2], ['Kick.wav', 1]]] satisfies Files[]) {
            const found = plan([], files)
            expect(effect(found)).toEqual(['+ Kick.wav', '+ kick (other version).wav'])
            expect(compared(found)).toMatchObject({added: ['Kick.wav'], besides: [{path: 'kick.wav', as: 'kick (other version).wav'}]})
        }
        // The same path in NFC, from two names on the disk.
        expect(effect(plan([], [['é.wav', 1], ['é.wav', 2]]))).toEqual(['+ é.wav', '+ é (other version).wav'])
        // As moves, the second finds its place taken.
        const records = [sample(1, 'x.wav', 1), sample(2, 'y.wav', 2)]
        const moved = plan(records, [['Kick.wav', 1], ['kick.wav', 2]], choose('moved', ''))
        expect([effect(moved), groupsOf(moved)]).toEqual([['x.wav -> Kick.wav'], ['. moved: Kick.wav', '. open: kick.wav']])
    })

    it('a file below what is a file in the library is unusable, and its content is stored all the same', () => {
        const found = plan([sample(1, 'Kit', 1)], [['Kit/k.wav', 5]], [], {lacking: [5]})
        expect(effect(found)).toEqual([])
        expect(compared(found)).toMatchObject({added: [], unusable: ['Kit/k.wav'], notHeld: ['Kit/k.wav'], allHeld: false})
    })

    it('refuses to give out places in a folder that cannot be read', () => {
        const scan = {unreadable: [{path: 'Shut', kind: 'folder', isTooLong: false} as const]}
        expect(thrown(() => plan([], [['Shut/k.wav', 5]], [], {scan}))).toMatchObject({code: 'UNREADABLE_FILE', details: ['Shut']})
    })

    it('is done in reasonable time for very many files that need another name, or have one sound', () => {
        const n = 20000
        const records = Array.from({length: n}, (_, i) => sample(i + 1, `new/${i}.wav`, 1))
        const started = Date.now()
        expect(effect(plan(records, Array.from({length: n}, (_, i) => [`old/${i}.wav`, 1] as const), choose('moved', '')))).toHaveLength(n)
        expect(effect(plan([], Array.from({length: n}, (_, i) => ['k.wav', i + 1] as const)))[n - 1]).toBe(`+ k (other version ${n - 1}).wav`)
        expect(Date.now() - started).toBeLessThan(15000)
    })
})

describe('how the older copy stands', () => {
    const LIBRARY = [sample(1, 'k.wav', 1)]

    it('counts files whose content no archive has confirmed, and none if no archive is known', () => {
        const files: Files = [['k.wav', 1], ['l.wav', 1], ['m.wav', 2]]
        const inOtherArchives = new Set([hash(2)])
        expect(compared(plan(LIBRARY, files, [], {inOtherArchives}))).toMatchObject({notArchived: 2, notInOtherArchives: 2})
        expect(compared(plan(LIBRARY, files))).toMatchObject({notArchived: null, notInOtherArchives: null})
        // This machine counts by what was read in its store, and apart from the others.
        const lacking = files.map(([, content]) => content).filter(content => content !== 2)
        expect(compared(plan(LIBRARY, files, [], {isArchive: true}))).toMatchObject({isArchive: true, notArchived: 0, notInOtherArchives: null})
        expect(compared(plan(LIBRARY, files, [], {isArchive: true, lacking}))).toMatchObject({notArchived: 2, notInOtherArchives: null})
        expect(compared(plan(LIBRARY, files, [], {isArchive: true, inOtherArchives}))).toMatchObject({notArchived: 0, notInOtherArchives: 2})
    })

    it('allHeld is false if anything changed meanwhile, and if there is no file at all', () => {
        expect(compared(plan(LIBRARY, [['k.wav', 1]], [], {changed: ['l.wav']}))).toMatchObject({allHeld: false, changed: ['l.wav']})
        expect(compared(plan(LIBRARY, []))).toMatchObject({allHeld: false, files: 0})
    })

    it('allHeld is false with an unusable file, or an open choice for content that is not held', () => {
        expect(compared(plan(LIBRARY, [['k.wav', 1]]))).toMatchObject({allHeld: true})
        expect(compared(plan(LIBRARY, [['k.wav', 1]], [], {unusable: ['link']}))).toMatchObject({allHeld: false, unusable: ['link']})
        expect(compared(plan(LIBRARY, [['l.wav', 1]], [], {lacking: [1]}))).toMatchObject({allHeld: false, notHeld: ['l.wav']})
        expect(compared(plan(LIBRARY, [['l.wav', 1]]))).toMatchObject({allHeld: true})
    })

    it('allHeld is false if the store has the content, but the history does not know it', () => {
        expect(compared(plan(LIBRARY, [['l.wav', 7]]))).toMatchObject({notHeld: [], allHeld: false})
    })

    it('every file that was read is in the plan, without where it is on the disk', () => {
        expect(plan(LIBRARY, [['k.wav', 1]]).sources).toEqual(
            [{path: 'k.wav', content: {hash: hash(1), size: 1}, seen: {size: 1, mtimeMs: 1}}])
    })
})

it('after its own changes, a comparison finds nothing to add and nothing to choose', () => {
    const records = [sample(1, 'a.wav', 1), sample(2, 'b.wav', 2), sample(3, 'Z/c.wav', 3), sample(4, 'd.wav', 4)]
    const files: Files = [['a.wav', 2], ['b.wav', 1], ['C/c.wav', 3], ['C/c2.wav', 3], ['d.wav', 50], ['n.wav', 60], ['N.wav', 61]]
    const choices = [...choose('moved', ''), ...choose('copies', '')]
    const first = plan(records, files, choices)
    const result = new Map(records.map(record => [record.id, record]))
    first.deltas.forEach(({after}) => result.set(after.id, after))
    first.ingests.forEach(({source, record}) => result.set(record.id, {...record, content: contentOf(files, source)}))
    const again = plan([...result.values()], files)
    expect(effect(first)).toHaveLength(7)
    expect(compared(again)).toMatchObject({...nothing, same: files.length})
    expect(effect(again)).toEqual([])
})

function contentOf(files: Files, source: string): {hash: string; size: number} {
    const [, content] = files[Number(source.slice('/old/'.length))]
    return {hash: hash(content), size: content}
}
