/** What status says while another command moves files in the folder: it takes no lock, so its two looks can differ. */
import fs from "node:fs"
import path from "node:path"
import {FolderOnDisk} from "@/cli/at-skipped"
import {statusLines} from "@/cli/output"
import {LibraryStatus} from "@/manager/library-status"
import {createLibraryLab, carryOut, filesIn, LibraryLab, stoppingAt, stopped} from "./library-lab"
import {CLEAN, createTwin, edit, pull} from "./twin-lab"

/** Lets the update make one file operation at a time, and tells when the folder is about to be listed. */
const mockPace = {
    isOn: false,
    go: (): void => undefined,
    waits: (): void => undefined,
    folder: '',
    onList: async (): Promise<void> => undefined,
}

jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const paced = <A extends unknown[], R>(work: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        if (mockPace.isOn) {
            await new Promise<void>(resolve => {
                mockPace.go = resolve
                mockPace.waits()
            })
        }
        return work(...args)
    }
    return {
        ...actual, rename: paced(actual.rename), link: paced(actual.link), unlink: paced(actual.unlink),
        readdir: async (dir: string, options: {withFileTypes: true}) => {
            if (dir === mockPace.folder) {
                await mockPace.onList()
            }
            return actual.readdir(dir, options)
        },
    }
})

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'old.wav': 'old'}
const AFTER = {'Kit/kick.wav': 'kick 2', 'Kit/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'hat.wav': 'hat'}

const NOTHING_AROUND = {samples: [], folders: new Map<string, FolderOnDisk>(), skipped: new Set<string>()}

let committed: LibraryLab
let theirs: LibraryLab
let ours: LibraryLab

beforeAll(async () => {
    const first = createLibraryLab()
    try {
        await first.init(FILES)
        theirs = createTwin(first)
        const other = await theirs.open()
        await edit(theirs, 'Drums/kick.wav', 'kick 2')
        await carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})
        await carryOut(other, {kind: 'add', sources: [theirs.writeOutside('hat.wav', 'hat')], into: ''})
        await carryOut(other, {kind: 'delete', path: 'old.wav'})
        committed = createTwin(first)
        await stopped(pull(committed, theirs, stoppingAt('committed')))
    } finally {
        first.cleanUp()
    }
})
afterAll(() => [committed, theirs].forEach(lab => lab.cleanUp()))
beforeEach(() => {
    ours = createTwin(committed)
})
afterEach(() => {
    mockPace.isOn = false
    mockPace.onList = async () => undefined
    ours.cleanUp()
})

interface Update {
    /** Lets it make one more operation; false if it has ended. */
    advance(): Promise<boolean>
    /** Lets it go on to its end. */
    finish(): Promise<void>
}

/** Starts the folder update, which stops before its first file operation. */
async function startUpdate(): Promise<Update> {
    const library = await ours.open()
    let hasEnded = false
    const nextStop = (): Promise<void> => new Promise(resolve => mockPace.waits = resolve)
    const first = nextStop()
    mockPace.isOn = true
    const work = library.finishPending().then(() => {
        hasEnded = true
    })
    await Promise.race([first, work])
    return {
        advance: async () => {
            if (!hasEnded) {
                const stop = nextStop()
                mockPace.go()
                await Promise.race([stop, work])
            }
            return !hasEnded
        },
        finish: async () => {
            mockPace.isOn = false
            mockPace.go()
            await work
        },
    }
}

/** Runs status, and the work each time that it has read the notes and is about to list the folder. */
async function statusWith(work: () => Promise<unknown>): Promise<LibraryStatus> {
    const library = await ours.open()
    mockPace.folder = ours.folder
    mockPace.onList = async () => {
        await work()
    }
    try {
        return await library.status()
    } finally {
        mockPace.onList = async () => undefined
    }
}

it('gives true lists if the update makes one step while it looks, wherever that is', async () => {
    const update = await startUpdate()
    let steps = 0
    for (let isRunning = true; isRunning;) {
        const works = [async () => {
            isRunning = await update.advance()
        }]
        const {updating, scan} = await statusWith(async () => works.pop()?.())
        expect({steps, updating, scan}).toEqual({steps, updating: false, scan: CLEAN})
        steps++
    }
    expect(steps).toBeGreaterThan(15)
    expect(ours.snapshot()).toEqual(AFTER)
    expect(await (await ours.open()).status()).toMatchObject({pending: false, updating: false, waiting: [], scan: CLEAN})
})

it('says that the folder is being changed if the update goes on whenever it looks, and ends', async () => {
    const update = await startUpdate()
    // Until the first file has left its place.
    while (ours.has('Drums/kick.wav') && ours.has('Drums/snare.wav') && ours.has('old.wav')) {
        await update.advance()
    }
    let looks = 0
    const status = await statusWith(async () => {
        looks++
        await update.advance()
    })
    expect(status).toMatchObject({updating: true, pending: true})
    expect(looks).toBeLessThan(10)
    const told = statusLines(ours.folder, status, NOTHING_AROUND, name => name).join('\n')
    expect(told).toContain('Another command is changing the folder right now')
    expect(told).not.toContain('are in none of the lists')
    await update.finish()
    expect(ours.snapshot()).toEqual(AFTER)
})

it('passes over what is not of the program where it keeps its notes', async () => {
    fs.mkdirSync(path.join(ours.data, 'aside'), {recursive: true})
    fs.writeFileSync(path.join(ours.data, 'aside/._x'), 'stray')
    expect(await (await ours.open()).status()).toMatchObject({updating: false, pending: true, scan: CLEAN})
})

it('tells an update that was stopped from one that goes on, and writes nothing', async () => {
    const update = await startUpdate()
    for (let step = 0; step < 12; step++) {
        await update.advance()
    }
    const before = {data: filesIn(ours.data), folder: ours.snapshot()}
    const status = await statusWith(async () => undefined)
    expect(status).toMatchObject({updating: false, pending: true, scan: CLEAN})
    expect({data: filesIn(ours.data), folder: ours.snapshot()}).toEqual(before)
    expect(statusLines(ours.folder, status, NOTHING_AROUND, name => name).join('\n'))
        .toContain('Files that are on their way are in none of the lists below')
    await update.finish()
})
