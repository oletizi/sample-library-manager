/** The order in which a projection has things written to the disk, which is what counts if the power is cut. */
import path from "node:path"
import {createSampleFolder, HEAD_2, record} from "./sample-folder"

const mockFlushed: string[] = []

jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    return {
        ...actual,
        open: async (file: string, flags?: string) => {
            const handle = await actual.open(file, flags)
            const sync = handle.sync.bind(handle)
            handle.sync = async () => {
                mockFlushed.push(file)
                await sync()
            }
            return handle
        },
    }
})

test('moves are on the disk before the note that says they are done, with one flush per folder', async () => {
    const lab = createSampleFolder()
    try {
        const numbers = [1, 2, 3]
        const state = await lab.given(
            [...numbers.map(number => record(number, `old/${number}.wav`, `${number}`)), record(4, 'c/4.wav', 'old')],
            Object.fromEntries([...numbers.map(number => [`old/${number}.wav`, `${number}`]), ['c/4.wav', 'old']]))
        await lab.ingest('newer')
        mockFlushed.length = 0
        await lab.project(HEAD_2, [...numbers.map(number => record(number, `to/${number}.wav`, `${number}`)),
            record(4, 'c/4.wav', 'newer')], state)
        const nameOf = (file: string): string => {
            if (file.startsWith(lab.folder)) {
                return path.join('folder', path.relative(lab.folder, file))
            }
            const [first, ...rest] = path.relative(lab.aside, file).split(path.sep)
            return first === '..' ? 'elsewhere' : ['aside', ...rest].join('/').replace(/\.new-.*/, '')
        }
        const flushed = mockFlushed.map(nameOf)
        const begun = flushed.indexOf('aside/manifest.json')
        expect(flushed.slice(0, begun)).toEqual(expect.arrayContaining(['aside/new/0', 'aside/new', 'aside/taken/0', 'aside/taken']))
        const steps = flushed.slice(begun + 1).join(' ').split('aside/notes').map(step => step.trim().split(' ').sort())
        expect(steps).toEqual([
            ['aside', 'aside/taken', 'aside/taken/0', 'folder/c', 'folder/old'],
            ['aside/taken', 'aside/taken/0'],
            // The emptied folder is gone, so the folder above it is flushed.
            ['aside/taken', 'aside/taken/0', 'folder', 'folder/c', 'folder/to'],
        ])
    } finally {
        lab.remove()
    }
})
