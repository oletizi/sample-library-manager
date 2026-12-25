/** Files that cannot be moved, because they are locked or their folder is read-only, hold up nothing else. */
import fs from "node:fs"
import path from "node:path"
import {errorCode, moveWithoutReplacing} from "@/manager/files"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {carryOut, Contents, createLibraryLab, LibraryLab} from "./library-lab"
import {closeFolder, isRoot, Lock, lockFile, LOCKS} from "./locks"
import {createSampleFolder, HEAD_2, record, SampleFolder} from "./sample-folder"

const notRoot = isRoot ? test.skip : test
const undo: (() => void)[] = []

/** Locks something until the test ends or it is unlocked. */
function hold(lock: Lock, folder: string, name: string): () => void {
    const release = lock(folder, name)
    const once = (): void => {
        const index = undo.indexOf(once)
        if (index !== -1) {
            undo.splice(index, 1)
            release()
        }
    }
    undo.push(once)
    return once
}

interface Case {
    /** Brings the library to where the operation starts, and gives the operation. */
    readonly prepare: (library: SampleLibrary, lab: LibraryLab) => Promise<Operation>
    /** The file that cannot be moved, and what waits because of it. */
    readonly locked: string
    readonly waiting: string
    readonly after: Contents
}

const CASES: Record<string, Case> = {
    move: {
        prepare: async () => ({kind: 'move', from: 'D/a.wav', to: 'E/a.wav'}),
        locked: 'D/a.wav', waiting: 'E/a.wav', after: {'E/a.wav': 'one'},
    },
    delete: {prepare: async () => ({kind: 'delete', path: 'D/a.wav'}), locked: 'D/a.wav', waiting: 'D/a.wav', after: {}},
    replace: {
        prepare: async (library, lab) => {
            lab.write('D/a.wav', 'one 2')
            const {change} = await carryOut(library, {kind: 'record'})
            return {kind: 'undo', change}
        },
        locked: 'D/a.wav', waiting: 'D/a.wav', after: {'D/a.wav': 'one'},
    },
    undo: {
        prepare: async library =>
            ({kind: 'undo', change: (await carryOut(library, {kind: 'move', from: 'D/a.wav', to: 'E/a.wav'})).change}),
        locked: 'E/a.wav', waiting: 'D/a.wav', after: {'D/a.wav': 'one'},
    },
}

describe('in a library', () => {
    let lab: LibraryLab
    beforeEach(() => lab = createLibraryLab())
    afterEach(() => {
        [...undo].forEach(release => release())
        lab.cleanUp()
    })

    describe.each(LOCKS)('%s', (_, lock) => {
        test.each(Object.keys(CASES))('stays and waits when a change is to %s it, until it can be moved', async name => {
            const {prepare, locked, waiting, after} = CASES[name]
            const library = await lab.init({'D/a.wav': 'one', 'b.wav': 'two', 'c.wav': 'three'})
            const operation = await prepare(library, lab)
            const content = lab.read(locked)
            const unlock = hold(lock, lab.folder, locked)

            const {change, kept, missing} = await carryOut(library, operation)

            expect(kept).toContain(locked)
            expect(missing).toEqual([])
            expect(await library.status()).toMatchObject({head: change, pending: false, waiting: [waiting],
                scan: {missing: [], edited: [], unknown: []}})
            expect(lab.snapshot()).toEqual({[locked]: content, 'b.wav': 'two', 'c.wav': 'three'})

            // Other changes go on.
            expect((await carryOut(library, {kind: 'delete', path: 'b.wav'})).kept).toContain(locked)
            expect(lab.snapshot()).toEqual({[locked]: content, 'c.wav': 'three'})

            unlock()
            expect(await carryOut(library, {kind: 'move', from: 'c.wav', to: 'd.wav'})).toMatchObject({kept: [], missing: []})
            expect(lab.snapshot()).toEqual({...after, 'd.wav': 'three'})
            expect((await library.status()).waiting).toEqual([])
        })
    })

    notRoot('a new file for a read-only folder waits too', async () => {
        const library = await lab.init({'D/a.wav': 'one', 'b.wav': 'two'})
        const unlock = hold(closeFolder, lab.folder, 'D/a.wav')
        const sources = [lab.writeOutside('n.wav', 'new')]
        expect((await carryOut(library, {kind: 'add', sources, into: 'D'})).kept).toEqual(['D/n.wav'])
        expect((await carryOut(library, {kind: 'move', from: 'b.wav', to: 'D/New/b.wav'})).kept).toContain('D/New/b.wav')
        expect(lab.snapshot()).toEqual({'D/a.wav': 'one', 'b.wav': 'two'})
        expect((await library.status()).waiting).toEqual(['D/New/b.wav', 'D/n.wav'])
        unlock()
        await carryOut(library, {kind: 'move', from: 'D/a.wav', to: 'a.wav'})
        expect(lab.snapshot()).toEqual({'a.wav': 'one', 'D/n.wav': 'new', 'D/New/b.wav': 'two'})
    })
})

describe('in a projection', () => {
    let lab: SampleFolder
    beforeEach(() => lab = createSampleFolder())
    afterEach(() => {
        [...undo].forEach(release => release())
        lab.remove()
    })

    const BEFORE = {'D/a.wav': 'one', 'D/b.wav': 'two', 'D/c.wav': 'old', 'D/e.wav': 'five', 'x.wav': 'six', 'y.wav': 'seven'}
    const AFTER = [record(1, 'a.wav', 'one'), record(3, 'D/c.wav', 'new'), record(4, 'E/e.wav', 'five'),
        record(5, 'D/a.wav', 'six'), record(6, 'x.wav', 'seven')]
    const samples = Object.entries(BEFORE).map(([name, content], index) => record(index + 1, name, content))

    describe.each(LOCKS)('%s', (_, lock) => {
        test('is not forgotten, wherever the projection is stopped', async () => {
            let steps = 0
            const LOCKED = ['D/a.wav', 'D/b.wav', 'D/c.wav']
            for (let stop = 0; stop === 0 || stop <= steps; stop++) {
                const state = await lab.given(samples, BEFORE)
                await lab.ingest('new')
                lab.write('D/e.wav', 'edit')
                const locks = lock === closeFolder ? [hold(lock, lab.folder, 'D/a.wav')]
                    : LOCKED.map(name => hold(lock, lab.folder, name))
                let done = 0
                const onStep = (): void => {
                    if (++done === stop) {
                        throw new Error('interrupted')
                    }
                }
                const project = () => lab.project(HEAD_2, AFTER, state, {onStep})
                const first = project()
                if (stop > 0) {
                    await expect(first).rejects.toThrow('interrupted')
                }
                const result = stop > 0 ? await project() : await first
                steps = stop > 0 ? steps : done

                const moved = lock === closeFolder ? {'D/e.wav': 'edit'} : {'E/e.wav': 'edit'}
                const held = {'D/a.wav': 'one', 'D/b.wav': 'two', 'D/c.wav': 'old', 'x.wav': 'six', 'y.wav': 'seven', ...moved}
                expect(lab.contents()).toEqual(held)
                expect(lab.asideFiles()).toEqual([])
                expect([...result.kept]).toEqual(expect.arrayContaining(LOCKED))
                expect([...result.state.entries.keys()].sort()).toEqual(Object.keys(held).sort())
                expect(result.state.entries.get('D/a.wav')?.id).toBe(samples[0].id)

                locks.forEach(unlock => unlock())
                const last = await lab.project(HEAD_2, AFTER, result.state)
                expect(last.kept).toEqual([])
                expect(lab.contents()).toEqual({'a.wav': 'one', 'D/a.wav': 'six', 'D/c.wav': 'new', 'E/e.wav': 'edit', 'x.wav': 'seven'})
                // Each stop starts anew, without what the last projection left to say it was finished.
                lab.remove()
                lab = createSampleFolder()
            }
            expect(steps).toBeGreaterThan(3)
        }, 120000)
    })

    notRoot('a file taken out whose folder is read-only meanwhile is dropped if it is stored, or else put beside', async () => {
        const state = await lab.given([record(1, 'D/a.wav', 'one'), record(2, 'D/b.wav', 'two')], {'D/a.wav': 'one', 'D/b.wav': 'two'})
        lab.write('D/b.wav', 'edit')
        lab.write('D/keep', 'x')
        const records = [record(1, 'E/a.wav', 'one'), record(2, 'E/b.wav', 'two')]
        let taken = 0
        await expect(lab.project(HEAD_2, records, state, {onStep: () => {
            if (++taken === 2) {
                throw new Error('interrupted')
            }
        }})).rejects.toThrow('interrupted')
        hold(closeFolder, lab.folder, 'D/keep')
        const result = await lab.project(HEAD_2, records, state)
        expect(result.kept).toEqual(['b (recovered).wav'])
        expect(lab.contents()).toEqual({'D/keep': 'x', 'E/a.wav': 'one', 'E/b.wav': 'two', 'b (recovered).wav': 'edit'})
    })

    notRoot('with no folder left to put it in, a file waits in the data folder', async () => {
        const state = await lab.given([record(1, 'D/a.wav', 'one')], {'D/a.wav': 'one'})
        lab.write('D/a.wav', 'edit')
        const records = [record(1, 'E/a.wav', 'one')]
        await expect(lab.project(HEAD_2, records, state, {onStep: () => {
            throw new Error('interrupted')
        }})).rejects.toThrow('interrupted')
        const locks = [hold(closeFolder, lab.folder, 'D/a.wav'), hold(closeFolder, lab.folder, 'any')]
        await expect(lab.project(HEAD_2, records, state)).rejects.toMatchObject({code: 'FOLDER_UNAVAILABLE'})
        expect(lab.asideFiles().map(file => fs.readFileSync(file, 'utf8'))).toEqual(['edit'])
        locks.forEach(unlock => unlock())
        expect((await lab.project(HEAD_2, records, state)).kept).toEqual([])
        expect(lab.contents()).toEqual({'E/a.wav': 'edit'})
    })

    const onMac = process.platform === 'darwin' ? test : test.skip
    onMac('a locked file is not taken for a disk without hard links', async () => {
        lab.write('a.wav', 'one')
        hold(lockFile, lab.folder, 'a.wav')
        const failure: unknown = await moveWithoutReplacing(path.join(lab.folder, 'a.wav'), path.join(lab.folder, 'b.wav'))
            .then(() => null, e => e)
        expect(errorCode(failure)).toBe('EPERM')
        expect(lab.contents()).toEqual({'a.wav': 'one'})
    })

    notRoot('a file that cannot be read is not removed', async () => {
        const state = await lab.given([record(1, 'a.wav', 'one')], {'a.wav': 'one'})
        fs.chmodSync(path.join(lab.folder, 'a.wav'), 0o000)
        const result = await lab.project(HEAD_2, [], state)
        fs.chmodSync(path.join(lab.folder, 'a.wav'), 0o644)
        expect(result).toMatchObject({kept: ['a.wav'], removed: 0})
        expect(lab.contents()).toEqual({'a.wav': 'one'})
        expect((await lab.project(HEAD_2, [], result.state)).removed).toBe(1)
    })

    notRoot('an emptied folder that cannot be removed stays', async () => {
        const state = await lab.given([record(1, 'D/E/a.wav', 'one')], {'D/E/a.wav': 'one'})
        hold(closeFolder, lab.folder, 'D/E')
        const result = await lab.project(HEAD_2, [], state)
        expect(result).toMatchObject({kept: ['D/E'], removed: 1})
        expect(fs.readdirSync(path.join(lab.folder, 'D'))).toEqual(['E'])
    })
})
