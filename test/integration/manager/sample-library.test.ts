import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SampleLibrary} from "@/manager/sample-library"
import {Plan} from "@/manager/types"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, refusal, runner, stoppingAt, stopped} from "./library-lab"
import {hashOf} from "./sample-folder"

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}

/** Every method of the API. */
async function callAll(library: SampleLibrary, plan: Plan): Promise<string[]> {
    const head = plan.expectedHead
    const calls = [
        () => library.plan({kind: 'record'}), () => library.apply(plan), () => library.finishPending(),
        () => library.status(), () => library.list(), () => library.find('k'), () => library.log(),
        () => library.show(head), () => library.restore(head, path.join(lab.root, 'out')), () => library.check(),
        () => lab.open(),
    ]
    const codes: string[] = []
    for (const call of calls) {
        codes.push((await refusal(call())).code)
    }
    return codes
}

const everyTime = (code: string): string[] => new Array<string>(11).fill(code)

describe('when the folder or its data cannot be used', () => {
    let library: SampleLibrary
    let plan: Plan
    beforeEach(async () => {
        library = await lab.init(FILES)
        plan = await library.plan({kind: 'move', from: 'Drums', to: 'Kit'})
    })

    test('a missing folder is refused by every method, and never created', async () => {
        fs.renameSync(lab.folder, `${lab.folder} away`)
        expect(await callAll(library, plan)).toEqual(everyTime('FOLDER_UNAVAILABLE'))
        expect(fs.existsSync(lab.folder)).toBe(false)
    })

    test('so is a link that leads nowhere', async () => {
        fs.renameSync(lab.folder, `${lab.folder} away`)
        fs.symlinkSync('/nowhere/at/all', lab.folder)
        expect(await callAll(library, plan)).toEqual(everyTime('FOLDER_UNAVAILABLE'))
    })

    test('so is a folder on another disk than its data', async () => {
        fs.renameSync(lab.data, `${lab.data} away`)
        fs.symlinkSync('/dev', lab.data)
        expect(await callAll(library, plan)).toEqual(everyTime('FOLDER_UNAVAILABLE'))
    })

    test('a folder without data is not a library', async () => {
        fs.renameSync(lab.data, `${lab.data} away`)
        expect(await callAll(library, plan)).toEqual(everyTime('NO_LIBRARY'))
        expect(fs.existsSync(lab.data)).toBe(false)
    })
})

test('a damaged machine file is refused', async () => {
    await lab.init()
    fs.writeFileSync(path.join(lab.data, 'machine.json'), '{"version":1,"id":"x","name":"n","sharesBlocks":true}')
    await expect(lab.open()).rejects.toMatchObject({code: 'BAD_RECORD'})
})

test('reading takes no lock and writes nothing', async () => {
    const library = await lab.init(FILES)
    fs.rmSync(path.join(lab.data, 'lock'), {force: true})
    fs.rmSync(path.join(lab.data, 'folder-state'))
    const names = (): string[] => fs.readdirSync(lab.data, {recursive: true, encoding: 'utf8'}).sort()
    const before = names()
    const [change] = await library.log()
    await library.show(change.id)
    await library.list()
    await library.find('k')
    expect(await library.status()).toMatchObject({pending: true, scan: {missing: [], edited: [], unknown: []}})
    expect(names()).toEqual(before)
})

test('list and find', async () => {
    const library = await lab.init({...FILES, 'drums.txt': 'x', 'Caf\u00e9/K.wav': 'y'})
    const paths = async (found: ReturnType<SampleLibrary['list']>): Promise<string[]> => (await found).map(r => r.path)
    expect(await paths(library.list())).toEqual(
        ['Bass/sub.wav', 'Caf\u00e9/K.wav', 'Drums/kick.wav', 'Drums/snare.wav', 'drums.txt'])
    expect(await paths(library.list('drums'))).toEqual(['Drums/kick.wav', 'Drums/snare.wav'])
    expect(await paths(library.list('Bass/sub.wav'))).toEqual(['Bass/sub.wav'])
    expect(await paths(library.find('DRUMS'))).toEqual(['Drums/kick.wav', 'Drums/snare.wav', 'drums.txt'])
    expect(await paths(library.find('cafe\u0301/k'))).toEqual(['Caf\u00e9/K.wav'])
    await carryOut(library, {kind: 'delete', path: 'Drums'})
    expect(await paths(library.find('drums'))).toEqual(['drums.txt'])
    expect(await library.status()).toMatchObject({samples: 3, bytes: 5})
})

test('log finds changes by path, date and number, and show gives what one did', async () => {
    const library = await lab.init(FILES)
    const moved = await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    const deleted = await carryOut(library, {kind: 'delete', path: 'Bass/sub.wav'})
    const kinds = async (filter: Parameters<SampleLibrary['log']>[0]): Promise<string[]> =>
        (await library.log(filter)).map(({kind}) => kind)

    expect(await kinds({})).toEqual(['delete', 'move', 'init', 'init'])
    expect(await kinds({path: 'Drums'})).toEqual(['move', 'init'])
    expect(await kinds({path: 'Drums/kick.wav'})).toEqual(['move', 'init'])
    expect(await kinds({path: 'Kit'})).toEqual(['move'])
    expect(await kinds({path: 'Drums', limit: 1})).toEqual(['move'])
    expect(await kinds({limit: 2})).toEqual(['delete', 'move'])
    expect(await kinds({limit: 0})).toEqual([])
    const [{at}] = await library.log()
    expect(await kinds({since: at})).toContain('delete')
    expect(await kinds({until: at})).not.toContain('delete')
    expect(await kinds({since: new Date(at.getTime() + 1000)})).toEqual([])

    const {change, deltas} = await library.show(moved.change)
    expect(change).toMatchObject({kind: 'move', summary: 'Move Drums to Kit (2 samples)'})
    expect(deltas.map(({before, after}) => [before?.path, after.path]).sort())
        .toEqual([['Drums/kick.wav', 'Kit/kick.wav'], ['Drums/snare.wav', 'Kit/snare.wav']])
    await expect(library.show(deleted.change.slice(0, 7))).rejects.toMatchObject({code: 'NOT_FOUND'})
})

test('log by path stops reading once it has enough', async () => {
    let reads = 0
    const counting: CommandRunner = {
        run: (command, args, options) => {
            reads += args.includes('diff-tree') ? 1 : 0
            return runner.run(command, args, options)
        },
    }
    const library = await lab.init(FILES, {runner: counting})
    await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
    await carryOut(library, {kind: 'move', from: 'Kit', to: 'Drums'})
    reads = 0
    expect(await library.log({path: 'Drums', limit: 1})).toHaveLength(1)
    expect(reads).toBe(1)
})

test('a file deleted behind the tool\'s back is put back by the next apply, not recorded as deleted', async () => {
    const library = await lab.init(FILES)
    lab.remove('Drums/kick.wav')
    expect((await library.status()).scan.missing).toEqual(['Drums/kick.wav'])
    await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
    expect(lab.snapshot()).toEqual({'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Low/sub.wav': 'sub'})
    expect((await library.log({path: 'Drums/kick.wav'})).map(({kind}) => kind)).toEqual(['init'])
})

test('an unrecorded edit survives undoing an older one, and record then keeps both', async () => {
    const library = await lab.init(FILES)
    lab.write('Drums/kick.wav', 'kick 2')
    const {change} = await carryOut(library, {kind: 'record'})
    lab.write('Drums/kick.wav', 'mine')
    const undone = await carryOut(library, {kind: 'undo', change})
    expect(undone.kept).toEqual(['Drums/kick.wav'])
    expect(lab.read('Drums/kick.wav')).toBe('mine')
    expect(await listed(library)).toEqual(hashes(FILES))

    expect((await carryOut(library, {kind: 'record'})).kept).toEqual([])
    const both = {...FILES, 'Drums/kick (edited copy).wav': 'mine'}
    expect(lab.snapshot()).toEqual(both)
    expect(await listed(library)).toEqual(hashes(both))
})

describe('undo and redo', () => {
    test('byte for byte, by the change or by its undo', async () => {
        const library = await lab.init(FILES)
        const {change} = await carryOut(library, {kind: 'delete', path: 'Drums'})
        const undo = await carryOut(library, {kind: 'undo', change})
        expect(lab.snapshot()).toEqual(FILES)
        await carryOut(library, {kind: 'redo', change: undo.change})
        expect(lab.snapshot()).toEqual({'Bass/sub.wav': 'sub'})
        const second = await carryOut(library, {kind: 'undo', change})
        expect(second.affected).toBe(2)
        const plan = await library.plan({kind: 'redo', change})
        expect(plan.meta.target).toBe(second.change)
        await library.apply(plan)
        expect(lab.snapshot()).toEqual({'Bass/sub.wav': 'sub'})
    })

    test('refuses the start of the library, changes that were not undone, and unknown changes', async () => {
        const library = await lab.init(FILES)
        for (const {id} of await library.log()) {
            const refused = await refusal(library.plan({kind: 'undo', change: id}))
            expect(refused.code).toBe('NOTHING_TO_DO')
            expect(refused.message).toBe('The start of the library cannot be undone')
        }
        const {change} = await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
        for (const id of [change, change.slice(0, 8), 'f'.repeat(40)]) {
            await expect(library.plan({kind: 'redo', change: id})).rejects.toMatchObject({code: 'NOT_FOUND'})
        }
        await expect(library.plan({kind: 'undo', change: change.slice(0, 8)})).rejects.toMatchObject({code: 'NOT_FOUND'})
    })
})

describe('redo by the change that was undone in parts', () => {
    const undoAt = async (library: SampleLibrary, change: string, at: string): Promise<string> =>
        (await carryOut(library, {kind: 'undo', change, path: at})).change

    test('by path, takes the undo that covers it', async () => {
        const library = await lab.init(FILES)
        const {change} = await carryOut(library, {kind: 'delete', path: 'Drums'})
        const first = await undoAt(library, change, 'Drums/kick.wav')
        await undoAt(library, change, 'Drums/snare.wav')
        const plan = await library.plan({kind: 'redo', change, path: 'Drums/kick.wav'})
        expect(plan.meta.target).toBe(first)
        await library.apply(plan)
        expect(lab.snapshot()).toEqual({'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'})
        // Only one undo is left to redo now.
        await carryOut(library, {kind: 'redo', change})
        expect(lab.snapshot()).toEqual({'Bass/sub.wav': 'sub'})
    })

    test('as a whole, names the undos to choose from', async () => {
        const library = await lab.init(FILES)
        const {change} = await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
        const undos = [await undoAt(library, change, 'Kit/kick.wav'), await undoAt(library, change, 'Drums/snare.wav')]
        for (const at of [undefined, 'Drums']) {
            const refused = await refusal(library.plan({kind: 'redo', change, path: at}))
            expect(refused).toMatchObject({code: 'NOT_FOUND', details: [...undos].reverse()})
            undos.forEach(id => expect(refused.message).toContain(id))
        }
        // By either of the names a sample had in the change.
        expect((await library.plan({kind: 'redo', change, path: 'Drums/kick.wav'})).meta.target).toBe(undos[0])
        expect((await library.plan({kind: 'redo', change: undos[1]})).deltas).toHaveLength(1)
    })
})

describe('when the store has lost a content', () => {
    const lose = (content: string): void =>
        fs.rmSync(path.join(lab.data, 'store', hashOf(content).slice(0, 2), hashOf(content)))
    const damage = (content: string, damaged: string): void => {
        const stored = path.join(lab.data, 'store', hashOf(content).slice(0, 2), hashOf(content))
        fs.chmodSync(stored, 0o644)
        fs.writeFileSync(stored, damaged)
    }

    test('changes to other samples go on, and a good copy brings it back', async () => {
        const library = await lab.init(FILES)
        lab.remove('Drums/kick.wav')
        lose('kick')
        const moved = await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
        expect(moved).toMatchObject({affected: 2, kept: [], missing: ['Kit/kick.wav']})
        expect(lab.snapshot()).toEqual({'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub'})
        expect(await library.status()).toMatchObject({pending: false, waiting: ['Kit/kick.wav']})

        const added = await carryOut(library, {kind: 'add', sources: [lab.writeOutside('good.wav', 'kick')], into: ''})
        expect(added.missing).toEqual([])
        expect(lab.snapshot()).toEqual({'Kit/kick.wav': 'kick', 'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'good.wav': 'kick'})
        expect((await library.status()).waiting).toEqual([])
    })

    test.each([['cut short', 'kic'], ['changed without changing size', 'kicK']])(
        'a change that needs a stored file that was %s is refused', async (_, damaged) => {
            const library = await lab.init(FILES)
            const {change} = await carryOut(library, {kind: 'delete', path: 'Drums'})
            damage('kick', damaged)
            expect(await refusal(carryOut(library, {kind: 'undo', change})))
                .toMatchObject({code: 'MISSING_CONTENT', details: ['Drums/kick.wav']})
            expect(await library.status()).toMatchObject({head: change, pending: false, waiting: []})
        })

    test('a good copy of the same audio under another name heals a damaged stored file', async () => {
        const library = await lab.init(FILES)
        const {change} = await carryOut(library, {kind: 'delete', path: 'Drums'})
        damage('kick', 'kicK')
        expect(lab.isStored('kick')).toBe(false)

        await carryOut(library, {kind: 'add', sources: [lab.writeOutside('good.wav', 'kick')], into: ''})

        expect(lab.isStored('kick')).toBe(true)
        await carryOut(library, {kind: 'undo', change})
        expect(lab.read('Drums/kick.wav')).toBe('kick')
    })
})

describe('samples whose file cannot be at its path yet', () => {
    test('are waiting, until the path is free', async () => {
        const library = await lab.init(FILES)
        const plan = await library.plan({kind: 'move', from: 'Drums/kick.wav', to: 'k.wav'})
        lab.write('k.wav', 'in the way')
        expect(await library.apply(plan)).toMatchObject({kept: ['k.wav'], missing: []})
        expect((await library.status()).waiting).toEqual(['k.wav'])
        lab.remove('k.wav')
        await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
        expect(lab.read('k.wav')).toBe('kick')
        expect((await library.status()).waiting).toEqual([])
    })

    test('an ordinary edit or a removed file is not waiting, an edit of an older version is', async () => {
        const library = await lab.init(FILES)
        lab.write('Drums/kick.wav', 'kick 2')
        lab.remove('Bass/sub.wav')
        expect((await library.status()).waiting).toEqual([])
        const {change} = await carryOut(library, {kind: 'record'})
        lab.write('Drums/kick.wav', 'mine')
        await carryOut(library, {kind: 'undo', change})
        expect((await library.status()).waiting).toEqual(['Drums/kick.wav'])
    })

    test('apply also reports what finishing an earlier change kept', async () => {
        const library = await lab.init(FILES)
        await stopped(carryOut(await lab.open(stoppingAt('committed')), {kind: 'delete', path: 'Drums/kick.wav'}))
        lab.write('Drums/kick.wav', 'mine')
        const {head} = await library.status()
        const nothing: Plan = {operation: {kind: 'record'}, expectedHead: head, deltas: [], ingests: [], skipped: [],
            needsConfirmation: false, meta: {version: 1, kind: 'add', machine: 'm', summary: 'Nothing'}}
        expect(await library.apply(nothing)).toMatchObject({affected: 0, kept: ['Drums/kick.wav'], missing: []})
    })
})

describe('status while another process changes the library', () => {
    /** Runs the work each time the status reads the records. */
    const interleaved = (work: () => Promise<unknown>): CommandRunner => ({
        run: async (command, args, options) => {
            const output = await runner.run(command, args, options)
            if (args.includes('ls-tree')) {
                await work()
            }
            return output
        },
    })

    test('looks again, and tells of one moment', async () => {
        const other = await lab.init(FILES)
        const works = [() => carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})]
        const library = await lab.open({runner: interleaved(async () => works.pop()?.())})
        const {head, ...status} = await library.status()
        expect(head).toBe((await other.log())[0].id)
        expect(status).toMatchObject({samples: 3, pending: false, waiting: [], scan: {missing: [], unknown: []}})
        expect(works).toEqual([])
    })

    test('gives up with LOCKED if it never stops', async () => {
        const other = await lab.init(FILES)
        let turn = 0
        const library = await lab.open({runner: interleaved(() => {
            turn++
            return carryOut(other, {kind: 'move', from: `Bass${turn === 1 ? '' : turn - 1}`, to: `Bass${turn}`})
        })})
        const refused = await refusal(library.status())
        expect(refused.code).toBe('LOCKED')
        expect(refused.message).toMatch(/being changed/)
    })
})

describe('apply', () => {
    test('refuses a plan made before another change, and changes nothing', async () => {
        const library = await lab.init(FILES)
        const stale = await library.plan({kind: 'delete', path: 'Drums'})
        const {change} = await carryOut(library, {kind: 'move', from: 'Bass', to: 'Low'})
        const before = lab.snapshot()
        await expect(library.apply(stale)).rejects.toMatchObject({code: 'STALE_PLAN'})
        expect(lab.snapshot()).toEqual(before)
        expect(await library.status()).toMatchObject({head: change, pending: false})
    })

    test('a plan survives being written as JSON', async () => {
        const library = await lab.init(FILES)
        lab.write('Drums/kick.wav', 'kick 2')
        lab.write('new.wav', 'new')
        const source = lab.writeOutside('hat.wav', 'hat')
        const viaJson = async (plan: Plan): Promise<string> => {
            const copy: Plan = JSON.parse(JSON.stringify(plan))
            expect(copy).toEqual(plan)
            return (await library.apply(copy)).change
        }
        await viaJson(await library.plan({kind: 'record'}))
        await viaJson(await library.plan({kind: 'add', sources: [source], into: ''}))
        const change = await viaJson(await library.plan({kind: 'delete', path: 'Drums'}))
        await viaJson(await library.plan({kind: 'undo', change}))
        const all = {...FILES, 'Drums/kick.wav': 'kick 2', 'new.wav': 'new', 'hat.wav': 'hat'}
        expect(lab.snapshot()).toEqual(all)
        expect(await listed(library)).toEqual(hashes(all))
    })

    test('a plan that does nothing commits nothing', async () => {
        const library = await lab.init(FILES, {now: () => new Date('2026-01-01T00:01:00Z'), settleMs: 3600_000})
        const {head} = await library.status()
        lab.write('Drums/kick.wav', 'changing')
        const result = await carryOut(library, {kind: 'record'})
        expect(result).toEqual({change: head, affected: 0, kept: [], missing: [],
            skipped: [{path: 'Drums/kick.wav', reason: 'still-changing'}]})
        expect((await library.status()).head).toBe(head)
    })

    test.each(['before', 'while'])('refuses a source that changes %s it is stored', async moment => {
        let change = (): void => undefined
        const changing: CommandRunner = {
            run: async (command, args, options) => {
                const output = await runner.run(command, args, options)
                if (path.basename(command) === 'cp') {
                    change()
                }
                return output
            },
        }
        const library = await lab.init(FILES, {runner: changing})
        const {head} = await library.status()
        const source = lab.writeOutside('hat.wav', 'hat')
        lab.write('new.wav', 'new')
        const plans = [await library.plan({kind: 'add', sources: [source], into: ''}),
            await library.plan({kind: 'record'})]
        const edit = (): void => {
            lab.writeOutside('hat.wav', 'tah')
            lab.write('new.wav', 'wen')
        }
        for (const plan of plans) {
            if (moment === 'before') {
                edit()
            } else {
                change = edit
            }
            await expect(library.apply(plan)).rejects.toMatchObject({code: 'STALE_PLAN'})
        }
        expect(await library.status()).toMatchObject({head, pending: false, scan: {unknown: ['new.wav']}})
    })

    test('refuses a plan that does not say how its sources looked, and one whose source is gone', async () => {
        const library = await lab.init(FILES)
        const source = lab.writeOutside('hat.wav', 'hat')
        const plan = await library.plan({kind: 'add', sources: [source], into: ''})
        const unseen: Plan = JSON.parse(JSON.stringify(plan, (key, value) => key === 'seen' ? undefined : value))
        await expect(library.apply(unseen)).rejects.toMatchObject({code: 'STALE_PLAN'})
        fs.rmSync(source)
        await expect(library.apply(plan)).rejects.toMatchObject({code: 'STALE_PLAN'})
    })

    test('refuses a plan from elsewhere that would make paths clash, or name audio that is not stored', async () => {
        const library = await lab.init(FILES)
        const {head} = await library.status()
        const plan = await library.plan({kind: 'move', from: 'Bass/sub.wav', to: 'x.wav'})
        const [{before, after}] = plan.deltas
        const clashing = {...plan, deltas: [{before, after: {...after, path: 'drums/KICK.wav'}}]}
        expect(await refusal(library.apply(clashing))).toMatchObject({code: 'PATH_TAKEN'})
        const unstored = {...plan, deltas: [{before, after: {...after, content: {hash: hashOf('nowhere'), size: 7}}}]}
        expect(await refusal(library.apply(unstored))).toMatchObject({code: 'MISSING_CONTENT'})
        expect(await library.status()).toMatchObject({head, pending: false})
        expect(lab.snapshot()).toEqual(FILES)
    })

    test('of two at once, one is LOCKED', async () => {
        const library = await lab.init(FILES)
        const plan = await library.plan({kind: 'move', from: 'Bass', to: 'Low'})
        const results = await Promise.allSettled([library.apply(plan), (await lab.open()).apply(plan)])
        expect(results.map(({status}) => status).sort()).toEqual(['fulfilled', 'rejected'])
        expect(results.find(({status}) => status === 'rejected')).toMatchObject({reason: {code: 'LOCKED'}})
        expect(await library.status()).toMatchObject({pending: false, samples: 3})
        expect(lab.has('Low/sub.wav')).toBe(true)
    })

    test('a full disk leaves the head and the folder unchanged, and nothing in staging', async () => {
        const library = await lab.init(FILES)
        const {head} = await library.status()
        const full: CommandRunner = {
            run: (command, args, options) => path.basename(command) === 'cp'
                ? runner.run('/bin/sh', ['-c', 'echo "cp: No space left on device" >&2; exit 1'])
                : runner.run(command, args, options),
        }
        const source = lab.writeOutside('hat.wav', 'hat')
        const refused = await refusal(carryOut(await lab.open({runner: full}), {kind: 'add', sources: [source], into: ''}))
        expect(refused).toMatchObject({code: 'COMMAND_FAILED'})
        expect(refused.message).toMatch(/No space left on device/)
        expect(await library.status()).toMatchObject({head, pending: false})
        expect(lab.snapshot()).toEqual(FILES)
        expect(fs.readdirSync(path.join(lab.data, 'staging'))).toEqual([])
    })

    test('reads each stored content that a change needs once, however many samples have it', async () => {
        const library = await lab.init({'a/1': 'kick', 'a/2': 'kick', 'a/3': 'kick', 'a/4': 'kick', 'b': 'sub'})
        const {change} = await carryOut(library, {kind: 'delete', path: 'a'})
        const plan = await library.plan({kind: 'undo', change})
        const reads = jest.spyOn(fs, 'createReadStream')
        try {
            await library.apply(plan)
            expect(reads.mock.calls.filter(([file]) => String(file).endsWith(hashOf('kick')))).toHaveLength(1)
        } finally {
            reads.mockRestore()
        }
    })

    test('sweeps what an interrupted ingest or a killed check left in staging', async () => {
        const library = await lab.init(FILES)
        const left = path.join(lab.data, 'staging', 'ingest-abc', 'copies')
        fs.mkdirSync(left, {recursive: true})
        fs.writeFileSync(path.join(left, '0'), 'half')
        fs.writeFileSync(path.join(lab.data, 'staging', 'probe-abc-source'), 'measure')
        await carryOut(library, {kind: 'add', sources: [lab.writeOutside('hat.wav', 'hat')], into: ''})
        expect(fs.readdirSync(path.join(lab.data, 'staging'))).toEqual([])
    })

    test('sweeps what an interrupted projection left in staging when that is finished', async () => {
        const library = await lab.init(FILES)
        await stopped(carryOut(await lab.open(stoppingAt('committed')), {kind: 'delete', path: 'Drums'}))
        fs.mkdirSync(path.join(lab.data, 'staging', 'project-old', 'files'), {recursive: true})
        await library.finishPending()
        expect(fs.readdirSync(path.join(lab.data, 'staging'))).toEqual([])
    })

    test('takes the time of a change from the clock it is given', async () => {
        const at = new Date('2026-03-05T12:00:00Z')
        const library = await lab.init({}, {now: () => at})
        await carryOut(library, {kind: 'add', sources: [lab.writeOutside('hat.wav', 'hat')], into: ''})
        expect((await library.log()).map(change => change.at)).toEqual([at, at])
    })
})

test('an unrecorded edit at a path the sample now needs as a folder is recorded without losing either', async () => {
    const library = await lab.init({'Drums/k.wav': 'new version'})
    const [sample] = await library.list()
    lab.write('Drums/k.wav', 'newer version')
    await carryOut(library, {kind: 'record'})
    // As if the sample had been at Drums when the file there was edited, and could not follow it since.
    fs.rmSync(path.join(lab.folder, 'Drums'), {recursive: true})
    lab.write('Drums', 'stale edit')
    const state = path.join(lab.data, 'folder-state')
    const [header] = fs.readFileSync(state, 'utf8').split('\n')
    const line = {path: 'Drums', id: sample.id, ...sample.content, mtimeMs: Number.MIN_SAFE_INTEGER}
    fs.writeFileSync(state, `${header}\n${JSON.stringify(line)}\nend\n`)
    expect((await library.status()).scan.edited).toMatchObject([{path: 'Drums'}])

    expect((await carryOut(library, {kind: 'record'})).kept).toEqual([])
    const both = {'Drums/k.wav': 'newer version', 'Drums/k (edited copy).wav': 'stale edit'}
    expect(lab.snapshot()).toEqual(both)
    expect(await listed(library)).toEqual(hashes(both))
    await expect(library.plan({kind: 'record'})).rejects.toMatchObject({code: 'NOTHING_TO_DO'})
})
