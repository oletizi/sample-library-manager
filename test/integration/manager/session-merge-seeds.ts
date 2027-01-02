/**
 * Runs the random sessions of three machines for one test file. The seeds are divided among the files, which run at the
 * same time. SESSION_SEEDS=<first>:<count> runs other seeds than the usual ones, divided in the same way.
 */
import {Contents, createLibraryLab, LibraryLab} from "./library-lab"
import {Station, Tally} from "./session-checks"
import {session} from "./session-merge"
import {createTwin} from "./twin-lab"

/** What could not be checked need not happen, but must stay a small part. */
type Happening = Exclude<keyof Tally, 'originsUnknown' | 'basesSkipped' | 'plansSkipped'>

/** What happens in any session. */
const ALWAYS: readonly Happening[] =
    ['changed', 'merged', 'interrupted', 'withConflicts', 'withEdits', 'stateLost', 'basesChecked', 'ownFilesChecked', 'swapped']
/**
 * For each file, its usual seed and what else must happen in it. Together that is everything that is to be checked. Where a
 * session is stopped depends on how many steps the program takes, so a change to those can make other seeds necessary.
 */
const SHARES: readonly {readonly seed: number; readonly happens: readonly Happening[]}[] = [
    {seed: 320, happens: [...ALWAYS, 'resolved', 'threeVersions']},
    {seed: 309, happens: [...ALWAYS, 'forwarded', 'withoutAudio', 'lostAtRest', 'editsForgotten', 'wrongButUncertain']},
    {seed: 301, happens: [...ALWAYS, 'refused', 'arrived', 'secret', 'bypassed', 'overtaken', 'contested']},
]
const ORIGINAL: Contents =
    {'k.wav': 'first', 'A/k.wav': 'the second', 'A/B/l.wav': 'the second', 'C/m': 'fourth one', 'l.wav': 'first'}

const emptyTally = (): Tally => ({
    changed: 0, refused: 0, merged: 0, forwarded: 0, interrupted: 0, withoutAudio: 0, arrived: 0, withConflicts: 0, withEdits: 0,
    stateLost: 0, lostAtRest: 0, secret: 0, swapped: 0, basesChecked: 0, ownFilesChecked: 0,
    wrongButUncertain: 0, editsForgotten: 0, bypassed: 0, overtaken: 0, contested: 0, resolved: 0, threeVersions: 0,
    originsUnknown: 0, basesSkipped: 0, plansSkipped: 0,
})

/** The seeds of a file out of those that SESSION_SEEDS gives. */
function shareOf(given: string, share: number): readonly number[] {
    const [first, count] = given.split(':').map(Number)
    return Array.from({length: count}, (_, index) => first + index).filter((_, index) => index % SHARES.length === share)
}

async function runSession(seed: number, tally: Tally): Promise<void> {
    const labs: LibraryLab[] = [createLibraryLab()]
    try {
        await labs[0].init(ORIGINAL, {settleMs: 0})
        labs.push(createTwin(labs[0]), createTwin(labs[0], 'desktop'))
        const stations = await Promise.all(labs.map(async (lab): Promise<Station> => ({
            lab, library: await lab.open(), precious: new Set(Object.values(ORIGINAL)), removed: new Set(), lacking: new Set(),
            secret: new Set(), origins: new Map(), hasLostState: false,
        })))
        await session(seed, stations, tally)
    } catch (e) {
        throw new Error(`Seed ${seed} (SESSION_SEEDS=${seed}:1): ${e instanceof Error ? e.stack : String(e)}`)
    } finally {
        labs.forEach(lab => lab.cleanUp())
    }
}

/** Defines the test of one file, of which `share` is the number, from 0. */
export function testSessions(share: number): void {
    const given = process.env.SESSION_SEEDS
    const {seed: usual, happens} = SHARES[share]
    const seeds = given === undefined || given === '' ? [usual] : shareOf(given, share)

    test('the files together demand everything that is to be checked', () => {
        const {originsUnknown, basesSkipped, plansSkipped, ...wanted} = emptyTally()
        expect([...new Set(SHARES.flatMap(each => each.happens))].sort()).toEqual(Object.keys(wanted).sort())
    })

    const run = seeds.length === 0 ? test.skip : test
    run(`three machines that merge at random keep every edit and end alike (seeds ${seeds.join(', ')})`, async () => {
        const tally = emptyTally()
        for (const seed of seeds) {
            await runSession(seed, tally)
        }
        if (given) {
            console.log(tally)
        } else {
            expect({tally, lacks: happens.filter(what => tally[what] === 0)}).toEqual({tally, lacks: []})
            expect(tally.basesSkipped).toBeLessThan((tally.basesChecked + tally.ownFilesChecked) / 10)
        }
    // Far more than it takes alone: on a computer that does much else at the same time, 240 s were not always enough.
    }, 60000 + seeds.length * 540000)
}
