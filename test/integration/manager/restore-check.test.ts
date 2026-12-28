/** Rebuilding an earlier state somewhere else, and verifying everything. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {checkLibrary} from "@/manager/check"
import {createCloner} from "@/manager/file-cloner"
import {FolderState, loadState} from "@/manager/folder-state"
import {openJournal} from "@/manager/journal/git-journal"
import {layoutFor} from "@/manager/layout"
import {withLock} from "@/manager/lock"
import {loadMachine} from "@/manager/machine-file"
import {CommandRunner} from "@/manager/process"
import {restoreRecords} from "@/manager/restore"
import {SampleLibrary} from "@/manager/sample-library"
import {ChangeId} from "@/manager/types"
import {carryOut, createLibraryLab, filesIn, LibraryLab, refusal, runner, takingSpace} from "./library-lab"
import {restoreNamed} from "./restore-names"
import {hashOf} from "./sample-folder"

/** Root can read a file whatever its mode. */
const notRoot = process.getuid?.() === 0 ? test.skip : test

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}

const stored = (content: string): string => path.join(lab.data, 'store', hashOf(content).slice(0, 2), hashOf(content))
const lose = (content: string): void => fs.rmSync(stored(content))

function damage(content: string, damaged: string): void {
    fs.chmodSync(stored(content), 0o644)
    fs.writeFileSync(stored(content), damaged)
}

async function headOf(library: SampleLibrary): Promise<ChangeId> {
    return (await library.log({limit: 1}))[0].id
}

const out = (name = 'out'): string => path.join(lab.root, name)
/** What is beside the targets, which a restore that fails must leave as it was. */
const beside = (): string[] => fs.readdirSync(lab.root).sort()

describe('restore', () => {
    test('rebuilds an earlier state after a move, an edit and a delete, and changes nothing', async () => {
        const library = await lab.init(FILES)
        const first = await headOf(library)
        await carryOut(library, {kind: 'move', from: 'Drums', to: 'Kit'})
        lab.write('Bass/sub.wav', 'a new sub')
        await carryOut(library, {kind: 'record'})
        await carryOut(library, {kind: 'delete', path: 'Kit/snare.wav'})
        const now = lab.snapshot()
        const data = fs.readdirSync(lab.data, {recursive: true, encoding: 'utf8'}).sort()

        expect(await library.restore(first, out())).toEqual({written: 3})

        expect(filesIn(out())).toEqual(FILES)
        expect(fs.statSync(out('out/Drums/kick.wav')).mode & 0o777).toBe(0o644)
        expect(await library.restore(await headOf(library), out('later'))).toEqual({written: 2})
        expect(filesIn(out('later'))).toEqual(now)
        expect(lab.snapshot()).toEqual(now)
        expect(fs.readdirSync(lab.data, {recursive: true, encoding: 'utf8'}).sort()).toEqual(data)
        expect(beside()).toEqual(['Samples', 'Samples.library-data', 'later', 'out'])
    })

    test('takes no lock, and writing to a restored file leaves the store alone', async () => {
        const library = await lab.init(FILES)
        const head = await headOf(library)
        await withLock(path.join(lab.data, 'lock'), 'another change', () => library.restore(head, out()))
        fs.writeFileSync(out('out/Drums/kick.wav'), 'mine now')
        expect(lab.isStored('kick')).toBe(true)
    })

    test('writes many samples of one content with few commands', async () => {
        const files = Object.fromEntries(Array.from({length: 40}, (_, i) => [`${i}/meta.json`, i < 20 ? 'a' : 'b']))
        await lab.init(files)
        let copies = 0
        const counting: CommandRunner = {
            run: (command, args, options) => {
                copies += command.endsWith('cp') ? 1 : 0
                return runner.run(command, args, options)
            },
        }
        const library = await lab.open({runner: counting})

        expect(await library.restore(await headOf(library), out())).toEqual({written: 40})

        expect(filesIn(out())).toEqual(files)
        expect(copies).toBeLessThan(12)
    })

    test('runs no cp and links nothing when the target is on another device', async () => {
        const files = {'a/k.wav': 'k', 'b/k.wav': 'k', 'c.wav': 'k'}
        const library = await lab.init(files)
        const layout = layoutFor(lab.folder)
        const commands: string[] = []
        const recording: CommandRunner = {
            run: (command, args, options) => {
                commands.push(command)
                return runner.run(command, args, options)
            },
        }
        const cloner = createCloner(recording, true)
        const store = createBlobStore({dir: layout.store, staging: layout.staging, cloner})

        const written = await restoreRecords(await library.list(), out(), {
            layout, store, cloner, runner: recording,
            deviceOf: async file => file === layout.data ? 1 : 2,
        })

        expect(written).toEqual({written: 3})
        expect(commands).toEqual([])
        expect(filesIn(out())).toEqual(files)
        const stats = fs.statSync(out('out/c.wav'))
        expect([stats.mode & 0o777, stats.nlink]).toEqual([0o644, 1])
    })

    test.each(['a file', 'a folder with a file'])('does not overwrite %s that appears at the target meanwhile', async what => {
        await lab.init(FILES)
        const appeared = what === 'a file' ? out() : out('out/mine')
        const meanwhile: CommandRunner = {
            run: async (command, args, options) => {
                if (command.endsWith('cp') && !fs.existsSync(appeared)) {
                    fs.mkdirSync(path.dirname(appeared), {recursive: true})
                    fs.writeFileSync(appeared, 'mine')
                }
                return runner.run(command, args, options)
            },
        }
        const library = await lab.open({runner: meanwhile})

        expect(await refusal(library.restore(await headOf(library), out()))).toMatchObject({code: 'ALREADY_EXISTS'})

        expect(fs.readFileSync(appeared, 'utf8')).toBe('mine')
        expect(beside()).toEqual(['Samples', 'Samples.library-data', 'out'])
    })

    test.each([['\u03c3', '\u03c2'], ['\u017f', 's']])(
        'loses no sample to a disk that takes %s and %s for one letter', async (one, other) => {
            await lab.init()
            const files = {[`._${one}`]: 'first', [other]: 'main', [`._${other}`]: 'second'}
            const restoring = restoreNamed(lab, files, out(), async file => file.includes('library-data') ? 1 : 2)
            // macOS takes them for one, as it is set up usually; Linux keeps them apart.
            if (process.platform === 'darwin') {
                await expect(restoring).rejects.toMatchObject(
                    {code: 'PATH_TAKEN', details: expect.arrayContaining([`._${one}`, `._${other}`])})
                expect(beside()).toEqual(['Samples', 'Samples.library-data', 'outside'])
            } else {
                expect(await restoring).toEqual({written: 3})
                expect(filesIn(out())).toEqual(files)
            }
        })

    test('refuses an empty folder that is a disk of its own', async () => {
        await lab.init()
        fs.mkdirSync(out())
        const mounted = async (file: string): Promise<number> => path.basename(file) === 'out' ? 2 : 1

        await expect(restoreNamed(lab, {a: 'a'}, out(), mounted)).rejects.toMatchObject(
            {code: 'BAD_PATH', message: expect.stringContaining('folder inside')})

        expect(fs.readdirSync(out())).toEqual([])
    })

    test('takes an empty folder', async () => {
        const library = await lab.init(FILES)
        fs.mkdirSync(out())
        await library.restore(await headOf(library), out())
        expect(filesIn(out())).toEqual(FILES)
    })

    test('refuses a folder that holds something, and a file', async () => {
        const library = await lab.init(FILES)
        const head = await headOf(library)
        fs.mkdirSync(out())
        fs.writeFileSync(out('out/mine'), 'mine')
        fs.writeFileSync(out('file'), 'mine')
        fs.symlinkSync(lab.root, out('link'))
        for (const target of ['out', 'file', 'link']) {
            expect(await refusal(library.restore(head, out(target)))).toMatchObject({code: 'ALREADY_EXISTS'})
        }
        expect(filesIn(out())).toEqual({mine: 'mine'})
    })

    test('refuses a target inside the library or its data, however it is reached', async () => {
        const library = await lab.init(FILES)
        const head = await headOf(library)
        fs.symlinkSync(lab.folder, out('to-folder'))
        fs.symlinkSync(lab.data, out('to-data'))
        const targets = [lab.folder, path.join(lab.folder, 'new'), path.join(lab.folder, 'Drums', 'new'), lab.data,
            path.join(lab.data, 'new'), out('to-folder/new'), out('to-data/store/new')]
        for (const target of targets) {
            expect(await refusal(library.restore(head, target))).toMatchObject({code: 'BAD_PATH'})
        }
        expect(lab.snapshot()).toEqual(FILES)
    })

    test('refuses a target without a parent, and a change that is not there', async () => {
        const library = await lab.init(FILES)
        const head = await headOf(library)
        expect(await refusal(library.restore(head, out('none/out')))).toMatchObject({code: 'NOT_FOUND'})
        expect(await refusal(library.restore('0'.repeat(40), out()))).toMatchObject({code: 'NOT_FOUND'})
        expect(beside()).toEqual(['Samples', 'Samples.library-data'])
    })

    test('lists every sample whose content is missing or damaged, and writes nothing', async () => {
        const library = await lab.init({...FILES, 'copy of kick.wav': 'kick'})
        const head = await headOf(library)
        lose('kick')
        damage('sub', 'SUB')

        expect(await refusal(library.restore(head, out()))).toMatchObject({
            code: 'MISSING_CONTENT', details: ['Bass/sub.wav', 'Drums/kick.wav', 'copy of kick.wav'],
        })
        expect(beside()).toEqual(['Samples', 'Samples.library-data'])
    })

    test('a failing copy leaves nothing behind', async () => {
        await lab.init(FILES)
        const failing: CommandRunner = {
            run: (command, args, options) => command.endsWith('cp')
                ? Promise.reject(new Error('the disk is full'))
                : runner.run(command, args, options),
        }
        const library = await lab.open({runner: failing})
        fs.mkdirSync(out())

        await expect(library.restore(await headOf(library), out())).rejects.toThrow('the disk is full')

        expect(beside()).toEqual(['Samples', 'Samples.library-data', 'out'])
        expect(fs.readdirSync(out())).toEqual([])
    })
})

const HEALTHY = {ok: true, missing: [], damaged: [], affected: [], journal: [], edited: [], unreadable: [], absent: []}

/** As on a disk that cannot share blocks: macOS then copies in full without saying so, Linux refuses. */
const fullCopies: CommandRunner = {
    run: (command, args, options) => {
        if (args.includes('--reflink=always')) {
            return runner.run('/bin/sh', ['-c', 'echo "cp: failed to clone" >&2; exit 1'])
        }
        return runner.run(command, command.endsWith('cp') ? args.filter(arg => arg !== '-c') : args, options)
    },
}

function setRecordedSharing(sharesBlocks: boolean): void {
    const file = path.join(lab.data, 'machine.json')
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), sharesBlocks}))
}

function git(...args: string[]): string {
    return execFileSync('git', [`--git-dir=${path.join(lab.data, 'journal')}`, ...args], {
        encoding: 'utf8',
        env: {
            ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x.invalid',
            GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x.invalid',
        },
    }).trim()
}

describe('check', () => {
    test('of a healthy library is ok, and leaves nothing behind', async () => {
        const library = await lab.init(FILES)
        await carryOut(library, {kind: 'delete', path: 'Bass'})
        fs.writeFileSync(`${stored('kick')}.damaged-00000000-0000-4000-8000-000000000000`, 'old damage')
        const data = fs.readdirSync(lab.data).sort()

        const report = await library.check()

        expect(report).toMatchObject(HEALTHY)
        expect(typeof report.sharesBlocks).toBe('boolean')
        expect(fs.readdirSync(lab.data).sort()).toEqual(data)
    })

    test('finds a damaged file, and a missing old version', async () => {
        const library = await lab.init(FILES)
        lab.write('Bass/sub.wav', 'a new sub')
        await carryOut(library, {kind: 'record'})
        damage('kick', 'KICK')
        lose('sub')

        expect(await library.check()).toMatchObject({
            ok: false, damaged: [hashOf('kick')], missing: [], oldVersions: [hashOf('sub')], affected: ['Drums/kick.wav'],
            journal: [], edited: [],
        })
    })

    notRoot('counts a stored file that cannot be read as damaged, and goes on', async () => {
        const library = await lab.init(FILES)
        fs.chmodSync(stored('kick'), 0o000)
        lose('sub')
        expect(await library.check()).toMatchObject({
            ok: false, damaged: [hashOf('kick')], missing: [hashOf('sub')],
            affected: ['Bass/sub.wav', 'Drums/kick.wav'],
        })
    })

    notRoot.each(['kept', 'lost'])('lists what cannot be read, with the note of what was written %s', async note => {
        const library = await lab.init({...FILES, 'Loops/a.wav': 'a'})
        lab.editSecretly('Drums/kick.wav', 'kicK')
        lose('snare')
        if (note === 'lost') {
            fs.rmSync(path.join(lab.data, 'folder-state'))
        }
        const closed = [path.join(lab.folder, 'Loops'), path.join(lab.folder, 'Bass/sub.wav')]
        closed.forEach(name => fs.chmodSync(name, 0o000))
        try {
            expect(await library.check()).toMatchObject({
                ok: false, missing: [hashOf('snare')], edited: ['Drums/kick.wav'],
                unreadable: ['Bass/sub.wav', 'Loops'], absent: [],
            })
        } finally {
            closed.forEach(name => fs.chmodSync(name, 0o755))
        }
    })

    test('measures sharing first, with files that the next change would sweep away', async () => {
        await lab.init(FILES)
        const layout = layoutFor(lab.folder)
        const done: string[] = []
        const recording: CommandRunner = {
            run: (command, args, options) => {
                if (command.endsWith('cp')) {
                    done.push(path.dirname(args[args.length - 1]))
                } else if (args.includes('fsck-merged') || args.includes('cat-file')) {
                    done.push('journal')
                }
                return runner.run(command, args, options)
            },
        }
        const library = await lab.open({runner: recording})
        done.length = 0
        await library.check()
        const probed = done.filter(at => at !== 'journal')
        expect(new Set(probed)).toEqual(new Set([layout.staging]))
        expect(done.slice(done.indexOf('journal')).filter(at => at !== 'journal')).toEqual([])
    })

    test('finds an edit that kept the size and time, which does not make it fail', async () => {
        const library = await lab.init(FILES)
        lab.editSecretly('Drums/kick.wav', 'kicK')
        lab.remove('Bass/sub.wav')
        expect(await library.check()).toMatchObject(
            {...HEALTHY, edited: ['Drums/kick.wav'], absent: ['Bass/sub.wav']})
    })

    test('lists a sample whose place holds no file, and does not fail for it', async () => {
        const library = await lab.init(FILES)
        lab.remove('Drums/kick.wav')
        fs.symlinkSync(lab.data, path.join(lab.folder, 'Drums/kick.wav'))
        fs.rmSync(path.join(lab.data, 'folder-state'))
        expect(await library.check()).toMatchObject({...HEALTHY, absent: ['Drums/kick.wav']})
    })

    test('lists a sample that waits because of another file, and the last copy of a deleted one', async () => {
        const library = await lab.init({'a.wav': 'one', 'b.wav': 'two', 'c.wav': 'three'})
        const plan = await library.plan({kind: 'move', from: 'a.wav', to: 'e.wav'})
        lab.write('e.wav', 'mine too')
        await library.apply(plan)
        lose('two')
        await carryOut(library, {kind: 'delete', path: 'b.wav'})
        expect(lab.read('b.wav')).toBe('two')
        expect(await library.status()).toMatchObject({waiting: ['e.wav'], lastCopies: ['b.wav']})
        expect(await library.check()).toMatchObject({ok: false, waiting: ['e.wav'], lastCopies: ['b.wav']})

        lab.write('store again.wav', 'two')
        await carryOut(library, {kind: 'record', paths: ['store again.wav']})
        expect(await library.status()).toMatchObject({waiting: ['e.wav'], lastCopies: []})
        expect(lab.has('b.wav')).toBe(false)
        expect(await library.check()).toMatchObject({ok: true, waiting: ['e.wav'], lastCopies: []})
    })

    test('a last copy that the owner took away is not missing', async () => {
        const library = await lab.init({'a.wav': 'one', 'b.wav': 'two'})
        lose('two')
        await carryOut(library, {kind: 'delete', path: 'b.wav'})
        lab.remove('b.wav')
        expect(await library.status()).toMatchObject({waiting: [], lastCopies: [], scan: {missing: []}})
    })

    test('finds edits when the note of what was written is lost, without writing it', async () => {
        const library = await lab.init(FILES)
        lab.editSecretly('Drums/kick.wav', 'kicK')
        fs.rmSync(path.join(lab.data, 'folder-state'))
        expect(await library.check()).toMatchObject({...HEALTHY, edited: ['Drums/kick.wav']})
        expect(fs.existsSync(path.join(lab.data, 'folder-state'))).toBe(false)
    })

    test('finds a hook file added to the journal', async () => {
        const library = await lab.init(FILES)
        fs.mkdirSync(path.join(lab.data, 'journal', 'hooks'), {recursive: true})
        fs.writeFileSync(path.join(lab.data, 'journal', 'hooks', 'pre-receive'), 'true')
        expect(await library.check()).toMatchObject({ok: false, journal: ['hook file: hooks/pre-receive']})
    })

    test('reports a history that cannot be read instead of failing', async () => {
        const library = await lab.init(FILES)
        git('update-ref', 'refs/heads/main', git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'by hand'))
        lose('kick')

        const report = await library.check()

        expect(report).toMatchObject({ok: false, missing: [hashOf('kick')]})
        expect(report.journal).toEqual([expect.stringContaining('Bad metadata')])
    })

    test('fails when copies no longer share their blocks as recorded', async () => {
        await lab.init(FILES)
        setRecordedSharing(true)
        const library = await lab.open({runner: fullCopies, freeBytes: takingSpace()})
        expect(await library.check()).toMatchObject({...HEALTHY, ok: false, sharesBlocks: false})
        setRecordedSharing(false)
        expect(await (await lab.open({runner: fullCopies, freeBytes: takingSpace()})).check()).toMatchObject({...HEALTHY, sharesBlocks: false})
    })
})

/** The parts of a check, so that a test can act in the middle of one. */
async function checking(overrides: {store?: (real: BlobStore) => BlobStore; earlier?: FolderState} = {}) {
    const layout = layoutFor(lab.folder)
    const machine = await loadMachine(layout.machine)
    const store = createBlobStore({dir: layout.store, staging: layout.staging, cloner: createCloner(runner, false)})
    const states = overrides.earlier ? [overrides.earlier] : []
    return checkLibrary({
        layout, runner, sharesBlocks: false, needsEveryVersion: false,
        journal: await openJournal(runner, layout.journal, machine, () => new Date()),
        store: overrides.store ? overrides.store(store) : store,
        readState: async () => {
            const state = states.shift() ?? await loadState(layout.state)
            if (!state) {
                throw new Error('There is no state file')
            }
            return state
        },
    })
}

describe('check while the library changes', () => {
    test('looks again at a content before reporting it', async () => {
        await lab.init(FILES)
        lose('kick')
        let asked = 0
        const report = await checking({
            store: real => ({
                ...real,
                condition: async hash => {
                    const found = await real.condition(hash)
                    if (hash === hashOf('kick') && ++asked === 1) {
                        await real.ingest([lab.writeOutside('good.wav', 'kick')])
                    }
                    return found
                },
            }),
        })
        expect(report).toMatchObject(HEALTHY)
        expect(asked).toBe(2)
    })

    test('does not take what the tool wrote meanwhile for an edit', async () => {
        const library = await lab.init(FILES)
        lab.write('Bass/sub.wav', 'a new sub')
        await carryOut(library, {kind: 'record'})
        lab.editSecretly('Drums/kick.wav', 'kicK')
        const earlier = await loadState(path.join(lab.data, 'folder-state'))
        const [{id}] = await library.log({limit: 1})
        await carryOut(library, {kind: 'undo', change: id})
        expect(lab.read('Bass/sub.wav')).toBe('sub')

        const report = await checking({earlier: earlier ?? undefined})

        expect(report.edited).toEqual(['Drums/kick.wav'])
    })
})
