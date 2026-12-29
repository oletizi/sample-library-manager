/** Files are not left out without a word if something is renamed, moved or removed while a folder is listed. */
import fs from "node:fs"
import path from "node:path"
import {LibraryPath, Operation} from "@/manager/types"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, refusal} from "./library-lab"

/** Called with each folder once its names have been read, before anything in it is looked at. */
let mockAfterReading: (folder: string) => void = () => undefined

jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    return {
        ...actual,
        readdir: async (...args: Parameters<typeof actual.readdir>) => {
            const found = await actual.readdir(...args)
            mockAfterReading(String(args[0]))
            return found
        },
    }
})

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => {
    mockAfterReading = () => undefined
    lab.cleanUp()
})

/** Acts once, just after the names in this folder were read. Tells whether that has come. */
function onceRead(folder: string, act: () => void): () => boolean {
    let hasActed = false
    mockAfterReading = read => {
        if (!hasActed && path.join(read) === folder) {
            hasActed = true
            act()
        }
    }
    return () => hasActed
}

const FILES = {'b.wav': 'b', 'Loops/a.wav': 'a'}

/** What happens to the folder with those files in it, and what is told as gone. */
const CHANGES: readonly (readonly [string, (folder: string) => void, string])[] = [
    ['a folder is renamed', folder => fs.renameSync(path.join(folder, 'Loops'), path.join(folder, 'Beats')), 'Loops'],
    ['a file is renamed', folder => fs.renameSync(path.join(folder, 'b.wav'), path.join(folder, 'c.wav')), 'b.wav'],
    ['a file is moved into a folder', folder => fs.renameSync(path.join(folder, 'b.wav'), path.join(folder, 'Loops/b.wav')), 'b.wav'],
]

describe.each(CHANGES)('%s', (_, change, gone) => {
    it('init: refuses, makes nothing, and takes in every file when it is run again', async () => {
        const hasActed = onceRead(lab.folder, () => change(lab.folder))
        const refused = await refusal(lab.init(FILES))
        expect(hasActed()).toBe(true)
        expect(refused).toMatchObject({code: 'STALE_PLAN', details: [gone], message: expect.stringMatching(/command again/)})
        expect(refused.message).toContain(lab.folder)
        expect(lab.traces()).toEqual([])
        expect(await listed(await lab.init())).toEqual(hashes(lab.snapshot()))
        expect(Object.values(lab.snapshot()).sort()).toEqual(['a', 'b'])
    })

    it('add: refuses, and takes in every file when it is run again', async () => {
        const library = await lab.init()
        const pack = path.join(lab.root, 'outside/Pack')
        Object.entries(FILES).forEach(([name, content]) => lab.writeOutside(`Pack/${name}`, content))
        const adding: Operation = {kind: 'add', sources: [pack], into: ''}
        const hasActed = onceRead(pack, () => change(pack))
        const refused = await refusal(library.plan(adding))
        expect(hasActed()).toBe(true)
        expect(refused).toMatchObject({code: 'STALE_PLAN', details: [path.join(pack, gone)]})
        await carryOut(library, adding)
        expect(Object.values(lab.snapshot()).sort()).toEqual(['a', 'b'])
    })

    it('record: refuses, and takes in every file when it is run again', async () => {
        const library = await lab.init()
        Object.entries(FILES).forEach(([name, content]) => lab.write(`Pack/${name}`, content))
        const pack = path.join(lab.folder, 'Pack')
        const hasActed = onceRead(pack, () => change(pack))
        expect(await refusal(library.plan({kind: 'record'}))).toMatchObject({code: 'STALE_PLAN', details: [`Pack/${gone}`]})
        expect(hasActed()).toBe(true)
        await carryOut(library, {kind: 'record'})
        expect(await listed(library)).toEqual(hashes(lab.snapshot()))
        expect((await library.list())).toHaveLength(2)
    })
})

it.each<[string, LibraryPath, boolean]>([
    ['the folder that it was in', 'Pack', true], ['a folder in what was renamed', 'Pack/Loops/Deep', true],
    ['another folder', 'Other', false],
])('a record of %s goes by whether that can lack files', async (_, named, isRefused) => {
    const library = await lab.init()
    for (const name of ['Pack/Loops/Deep/a.wav', 'Other/o.wav']) {
        lab.write(name, name)
    }
    const pack = path.join(lab.folder, 'Pack')
    onceRead(pack, () => fs.renameSync(path.join(pack, 'Loops'), path.join(pack, 'Beats')))
    const planned = library.plan({kind: 'record', paths: [named]})
    if (isRefused) {
        expect(await refusal(planned)).toMatchObject({code: 'STALE_PLAN', details: ['Pack/Loops']})
    } else {
        expect((await planned).ingests.map(({record}) => record.path)).toEqual(['Other/o.wav'])
    }
})
