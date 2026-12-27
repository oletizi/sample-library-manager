import fs from "node:fs"
import path from "node:path"
import {carryOut, createLibraryLab, LibraryLab, refusal} from "./library-lab"

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

describe('add', () => {
    test('a folder keeps its own name, files go straight in, and the sources stay', async () => {
        const library = await lab.init({'k.wav': 'k'})
        lab.writeOutside('Kicks/a.wav', 'a')
        lab.writeOutside('Kicks/Deep/b.wav', 'b')
        lab.writeOutside('Kicks/.DS_Store', 'finder')
        const kicks = path.join(lab.root, 'outside', 'Kicks')
        const single = lab.writeOutside('c.wav', 'c')
        // Relative to where the program runs.
        const sources = [path.relative(process.cwd(), kicks), single]
        const result = await carryOut(library, {kind: 'add', sources, into: 'Drums'})
        expect(result.affected).toBe(3)
        expect(lab.snapshot()).toEqual({'k.wav': 'k',
            'Drums/Kicks/a.wav': 'a', 'Drums/Kicks/Deep/b.wav': 'b', 'Drums/c.wav': 'c'})
        expect(fs.readFileSync(path.join(kicks, 'a.wav'), 'utf8')).toBe('a')
        await carryOut(library, {kind: 'add', sources: [`${kicks}/`], into: ''})
        expect(lab.read('Kicks/a.wav')).toBe('a')
    })

    test('lists everything it cannot store, and everything that is missing', async () => {
        const library = await lab.init()
        lab.writeOutside('Kicks/a.wav', 'a')
        const outside = path.join(lab.root, 'outside')
        fs.symlinkSync('a.wav', path.join(outside, 'Kicks/link.wav'))
        fs.symlinkSync(path.join(outside, 'Kicks'), path.join(outside, 'link'))
        const bad = lab.writeOutside('bad\nname.wav', 'x')
        const sources = [path.join(outside, 'Kicks'), path.join(outside, 'link'), bad]
        const refused = await refusal(library.plan({kind: 'add', sources, into: ''}))
        expect(refused.code).toBe('UNSUPPORTED_FILE')
        expect([...refused.details].sort()).toEqual([path.join(outside, 'Kicks/link.wav'), bad, sources[1]].sort())

        const missing = [path.join(outside, 'one'), path.join(outside, 'two')]
        const notFound = await refusal(library.plan({kind: 'add', sources: [...missing, bad], into: ''}))
        expect(notFound).toMatchObject({code: 'NOT_FOUND', details: missing})
        const nothing = path.join(outside, '.DS_Store')
        fs.writeFileSync(nothing, 'finder')
        await expect(library.plan({kind: 'add', sources: [nothing], into: ''})).rejects.toMatchObject({code: 'NOTHING_TO_DO'})
    })

    test('refuses what lies in the library, its data, or around them, by whatever name', async () => {
        const library = await lab.init({'Drums/k.wav': 'k'})
        fs.symlinkSync(lab.root, `${lab.root}-link`)
        try {
            const inside = [lab.folder, path.join(lab.folder, 'Drums/k.wav'), path.join(`${lab.root}-link`, 'Samples/Drums'),
                lab.root, lab.data, path.join(lab.data, 'store')]
            if (fs.existsSync(lab.folder.toUpperCase())) {
                inside.push(path.join(lab.root, 'SAMPLES/drums'))
            }
            for (const source of inside) {
                expect({source, code: (await refusal(library.plan({kind: 'add', sources: [source], into: 'x'}))).code})
                    .toEqual({source, code: 'BAD_PATH'})
            }
        } finally {
            fs.unlinkSync(`${lab.root}-link`)
        }
    })
})

describe('record', () => {
    test('leaves out files still being written, also a little ahead of the clock', async () => {
        const now = Date.parse('2026-06-01T12:00:00Z')
        const library = await lab.init({'k.wav': 'k', 'l.wav': 'l'}, {now: () => new Date(now), settleMs: 5000})
        const writeAt = (name: string, time: number): void => {
            lab.write(name, `${name} written`)
            fs.utimesSync(path.join(lab.folder, name), time / 1000, time / 1000)
        }
        writeAt('k.wav', now - 4999)
        writeAt('l.wav', now - 5000)
        writeAt('ahead.wav', now + 5000)
        writeAt('far ahead.wav', now + 5001)
        const {skipped} = await carryOut(library, {kind: 'record'})
        expect([...skipped].sort((a, b) => a.path < b.path ? -1 : 1)).toEqual(
            [{path: 'ahead.wav', reason: 'still-changing'}, {path: 'k.wav', reason: 'still-changing'}])
        const {scan} = await library.status()
        expect(scan).toMatchObject({edited: [{path: 'k.wav'}], unknown: ['ahead.wav']})
        expect((await library.list()).map(r => r.path)).toEqual(['far ahead.wav', 'k.wav', 'l.wav'])
    })

    test('takes files by the names they have on disk', async () => {
        const library = await lab.init({'u.wav': 'u'})
        const decomposed = 'Cafe\u0301/e\u0301.wav'
        lab.write(decomposed, 'accents')
        const plan = await library.plan({kind: 'record'})
        expect(plan.ingests).toMatchObject([{source: path.join(lab.folder, decomposed), record: {path: 'Caf\u00e9/\u00e9.wav'}}])
        await library.apply(plan)
        lab.write(decomposed, 'edited')
        await carryOut(library, {kind: 'record', paths: ['Caf\u00e9']})
        expect(lab.snapshot()).toEqual({'u.wav': 'u', 'Caf\u00e9/\u00e9.wav': 'edited'})
        expect((await library.status()).scan).toEqual({missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []})
    })
})
