/** A hold, a release, and a record in a released folder, killed after every step on the disk, and finished by the next run. */
import {Operation} from "@/manager/types"
import {atStep, MOST_STEPS} from "../sync/sync-sweep"
import {BASS, FILES, hold, release} from "./holding-lab"
import {runAndKill} from "./kill-switch"
import {carryOut, createLibraryLab, LibraryLab} from "./library-lab"
import {CLEAN, createTwin} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

let lab: LibraryLab
beforeAll(async () => {
    lab = createLibraryLab()
    await lab.init(FILES)
})
afterAll(() => lab.cleanUp())

interface Case {
    readonly name: string
    readonly isReleased: boolean
    /** Files of the owner's that are not recorded yet. */
    readonly own: Record<string, string>
    readonly operation: Operation
    /** What the folder has in the end. */
    readonly after: Record<string, string>
    readonly stored: readonly string[]
}

const CASES: readonly Case[] = [
    {name: 'a release', isReleased: false, own: {}, operation: release('Drums'), after: BASS, stored: Object.values(FILES)},
    {name: 'a hold', isReleased: true, own: {}, operation: hold('Drums'), after: FILES, stored: Object.values(FILES)},
    {
        name: 'a record in a released folder', isReleased: true, own: {'Drums/ride.wav': 'ride'}, operation: {kind: 'record'}, after: BASS,
        stored: [...Object.values(FILES), 'ride'],
    },
]

it.each(CASES)('$name', async ({isReleased, own, operation, after, stored}) => {
    let killed = true
    let step = 1
    for (; killed && step < MOST_STEPS; step++) {
        const twin = createTwin(lab)
        try {
            await atStep(step, async () => {
                const library = await twin.open()
                if (isReleased) {
                    await carryOut(library, release('Drums'))
                }
                Object.entries(own).forEach(([name, content]) => twin.write(name, content))
                const before = twin.snapshot()
                const {head} = await library.status()

                killed = await runAndKill({left: step, afterwards: true, only: ['rename', 'link', 'unlink', 'mkdir', 'rm']},
                    async () => carryOut(await twin.open(), operation))
                // Every audio file is in the folder or in the store at each moment.
                const there = new Set(Object.values(twin.snapshot()))
                expect(stored.filter(content => !there.has(content) && !twin.isStored(content))).toEqual([])

                const again = await twin.open()
                await again.finishPending()
                const isRecorded = (await again.status()).head !== head
                expect(twin.snapshot()).toEqual(isRecorded ? after : before)
                if (!isRecorded) {
                    await carryOut(again, operation)
                }
                expect(twin.snapshot()).toEqual(after)
                expect(stored.filter(content => !twin.isStored(content))).toEqual([])
                expect(await again.status()).toMatchObject({pending: false, waiting: [], lastCopies: [], scan: CLEAN})
                expect((await again.check()).ok).toBe(true)
            })
        } finally {
            twin.cleanUp()
        }
    }
    expect(killed).toBe(false)
    expect(step).toBeGreaterThan(10)
}, 600_000)
