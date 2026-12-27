/**
 * Random sessions with three machines that change one library and merge at random, two at a time, without all the audio,
 * stopped at random steps or killed at random file operations, while their owners edit files that are not recorded. Some
 * files hold the same audio, and some trade places. In the end they merge in any order until nothing is new.
 * SESSION_SEEDS=<first>:<count> runs other seeds than the usual ones.
 */
import fs from "node:fs"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {mergeHistory} from "@/manager/merge/history-merger"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {Operation, SampleRecord} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {Contents, createLibraryLab, hashes, isStop, LibraryLab, listed, stoppingAt} from "./library-lab"
import {createRandom, Random} from "./random"
import {hashOf} from "./sample-folder"
import {
    checkFolder, checkNothingLost, checkTold, openJournalOf, recordedContents, Station, storedHere, Tally,
} from "./session-checks"
import {createOwner, FOLDERS, NAMES} from "./session-owner"
import {checkBases, checkPlan, editsOutOfPlace, forgetState, setApart, writeAsOwner} from "./session-origins"
import {createTwin, deliver, journalOf, machineOf, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
/** What an operation may be refused with. A merge may not be refused at all. */
const REFUSALS = ['PATH_TAKEN', 'UNRECORDED_EDITS', 'NOTHING_TO_DO', 'NOT_FOUND', 'BAD_PATH', 'MISSING_CONTENT']

type Work = (library: SampleLibrary) => Promise<unknown>

/** False if the operation was refused. */
async function isAccepted(work: () => Promise<unknown>): Promise<boolean> {
    try {
        await work()
        return true
    } catch (e) {
        if (e instanceof ManagerError && REFUSALS.includes(e.code)) {
            return false
        }
        throw e
    }
}

async function randomOperation(random: Random, made: {count: number}, {lab, library}: Station): Promise<Operation> {
    const paths = (await library.list()).map(record => record.path)
    const somewhere = (): string => {
        const name = paths.length > 0 ? random.pick(paths) : random.pick(NAMES)
        return random.chance(0.3) && name.includes('/') ? path.posix.dirname(name) : name
    }
    const changes = (await library.log()).filter(({kind}) => kind !== 'init')
    const kind = random.below(changes.length > 0 ? 10 : 7)
    if (kind === 0) {
        const content = `added ${++made.count}`
        const source = lab.writeOutside(`${made.count}/${random.pick(NAMES)}`, content)
        return {kind: 'add', sources: [source], into: random.pick(FOLDERS)}
    }
    if (kind <= 2) {
        return {kind: 'move', from: somewhere(), to: path.posix.join(random.pick(FOLDERS), random.pick(NAMES))}
    }
    if (kind === 3) {
        return {kind: 'delete', path: somewhere()}
    }
    if (kind <= 6) {
        return random.chance(0.7) ? {kind: 'record'} : {kind: 'record', paths: [somewhere()]}
    }
    return {kind: kind <= 8 ? 'undo' : 'redo', change: random.pick(changes).id}
}

/** The owner can leave an empty folder where a sample belongs, and the tool does not remove what it did not empty. */
function removeEmptyFolders(folder: string): void {
    for (const entry of fs.readdirSync(folder, {withFileTypes: true}).filter(entry => entry.isDirectory())) {
        const inner = path.join(folder, entry.name)
        removeEmptyFolders(inner)
        if (fs.readdirSync(inner).length === 0) {
            fs.rmdirSync(inner)
        }
    }
}

async function session(seed: number, stations: readonly Station[], tally: Tally): Promise<void> {
    const random = createRandom(seed)
    const made = {count: 0}
    const mergeOf = (from: Station): Work => library => library.mergeFrom(journalOf(from.lab), machineOf(from.lab))

    /** Two different machines, in either order. */
    function randomPair(): readonly [Station, Station] {
        const one = random.pick(stations)
        return [one, random.pick(stations.filter(station => station !== one))]
    }

    /** Does the work, perhaps with an interruption, after which another program finishes it. */
    async function carryOut(station: Station, work: Work): Promise<void> {
        const {lab, library} = station
        const {head, scan} = await library.status()
        const outOfPlace = await editsOutOfPlace(station, scan.edited)
        const removedBefore = station.removed
        station.removed = new Set()
        const owner = createOwner(random, made, station, tally)
        const way = random.below(3)
        if (way === 0) {
            tally[await isAccepted(() => work(library)) ? 'changed' : 'refused']++
        } else {
            let isStopped = false
            if (way === 1) {
                const stopping = await lab.open(stoppingAt(random.pick(STEPS)))
                await isAccepted(() => work(stopping).catch(e => {
                    if (!isStop(e)) {
                        throw e
                    }
                    isStopped = true
                }))
            } else {
                const dying = await lab.open()
                isStopped = await runAndKill({left: 1 + random.below(50), afterwards: random.chance(0.5), only: []},
                    () => isAccepted(() => work(dying)))
            }
            await checkNothingLost(station, true)
            if (isStopped) {
                tally.interrupted++
                await checkTold(station, removedBefore)
                if (random.chance(0.5)) {
                    await owner()
                }
                if (random.chance(0.35)) {
                    loseState(station, outOfPlace)
                }
                if (random.chance(0.3)) {
                    const dying = await lab.open()
                    await runAndKill({left: 1 + random.below(30), afterwards: random.chance(0.5), only: []},
                        () => dying.finishPending())
                    await checkNothingLost(station, true)
                }
            }
            await (await lab.open()).finishPending()
        }
        if ((await library.status()).head === head) {
            removedBefore.forEach(name => station.removed.add(name))
        } else {
            station.lacking = new Set(Object.values(await listed(library)).filter(hash => !storedHere(station, hash)))
        }
        await checkNothingLost(station)
        await checkFolder(station)
        await checkBases(station, tally)
    }

    const apply = (station: Station, operation: Operation): Promise<void> => carryOut(station, async library => {
        const plan = await library.plan(operation)
        await checkPlan(station, plan, tally)
        return library.apply(plan)
    })

    /** The state is gone or cut short. */
    function loseState(station: Station, outOfPlace: ReadonlySet<number>): void {
        const file = stateOf(station.lab)
        if (fs.existsSync(file) && random.chance(0.5)) {
            fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2))
        } else {
            fs.rmSync(file, {force: true})
        }
        forgetState(station, outOfPlace)
        tally.stateLost++
    }

    /** The state is lost while no change is pending, so that no notes tell where the folder was. */
    async function loseAtRest(station: Station): Promise<void> {
        const {library} = station
        loseState(station, await editsOutOfPlace(station, (await library.status()).scan.edited))
        // Before and after it is saved again.
        await checkBases(station, tally)
        await library.finishPending()
        await checkNothingLost(station)
        await checkBases(station, tally)
        tally.lostAtRest++
    }

    /** Two samples trade places on one machine. */
    async function swap(station: Station): Promise<void> {
        const names = Object.keys(await listed(station.library))
        const [one, two] = [random.pick(names), random.pick(names)]
        if (one !== two) {
            const between = `Between ${++made.count}`
            await apply(station, {kind: 'move', from: one, to: between})
            await apply(station, {kind: 'move', from: two, to: one})
            await apply(station, {kind: 'move', from: between, to: two})
            tally.swapped++
        }
    }

    /** A sample that both have in the same version at the same path, in files that nobody edited. */
    async function sameOnBoth(to: Station, from: Station): Promise<SampleRecord | undefined> {
        const there = new Map((await from.library.list()).map(record => [record.id, record]))
        const isUntouched = ({lab}: Station, {path: name, content: {hash}}: SampleRecord): boolean =>
            lab.has(name) && hashOf(lab.read(name)) === hash
        const {waiting, scan: {unknown}} = await to.library.status()
        return (await to.library.list()).find(record => {
            const other = there.get(record.id)
            return other?.path === record.path && other.content.hash === record.content.hash
                && isUntouched(to, record) && isUntouched(from, record) && ![...waiting, ...unknown].includes(record.path)
        })
    }

    async function editAt(station: Station, name: string): Promise<void> {
        const content = `${station.lab.has(name) ? 'edit' : 'new'} ${++made.count} by the owner`
        await writeAsOwner(station, tally, name, content, () => station.lab.write(name, content))
        station.precious.add(content)
    }

    /** A newer version of a sample arrives while its file has an edit of the old one, which is recorded later. */
    async function overtake(to: Station, from: Station): Promise<void> {
        const sample = await sameOnBoth(to, from)
        if (sample !== undefined) {
            await editAt(from, sample.path)
            await apply(from, {kind: 'record', paths: [sample.path]})
            await editAt(to, sample.path)
            await merge(to, from, random.chance(0.7))
            await apply(to, {kind: 'record'})
            tally.overtaken++
        }
    }

    /**
     * An edit is about to be recorded when the program dies. Its journal then gets the other machine's edit of that
     * sample in another way than through the library, which leaves the note of what was to be recorded.
     */
    async function bypass(to: Station, from: Station): Promise<void> {
        const sample = await sameOnBoth(to, from)
        if (sample === undefined) {
            return
        }
        const name = sample.path
        for (const station of [to, from]) {
            await editAt(station, sample.path)
        }
        const record: Operation = {kind: 'record', paths: [name]}
        const stopping = await to.lab.open(stoppingAt('noted'))
        await isAccepted(async () => stopping.apply(await stopping.plan(record)).catch(e => {
            if (!isStop(e)) {
                throw e
            }
        }))
        await apply(from, record)
        deliver(from.lab, to.lab)
        const journal = await openJournalOf(to.lab)
        await mergeHistory(journal, await journal.receive(journalOf(from.lab), machineOf(from.lab)),
            {version: 1, kind: 'merge', machine: machineOf(to.lab), summary: 'merge', from: machineOf(from.lab)})
        tally.bypassed++
        await carryOut(to, library => library.finishPending())
    }

    /**
     * A file of one owner is in the way of a sample that the other machine adds, or is an edit of one that it deletes.
     * Then nothing but its place tells what it is, and its owner says that it is an edit, or that it is a file apart.
     */
    async function contest(to: Station, from: Station): Promise<void> {
        const sample = random.chance(0.6) ? await sameOnBoth(to, from) : undefined
        const name = sample?.path ?? `Way ${++made.count}.wav`
        const isWanted = sample === undefined || random.chance(0.5)
        await editAt(to, name)
        if (sample) {
            await apply(from, {kind: 'delete', path: name})
        }
        const add = async (station: Station, wanted: string): Promise<void> => apply(station, {
            kind: 'add', into: path.posix.dirname(wanted).replace(/^\.$/, ''),
            sources: [station.lab.writeOutside(`${++made.count}/${path.posix.basename(wanted)}`, `added ${made.count}`)],
        })
        if (isWanted) {
            await add(from, name)
        }
        await merge(to, from, true)
        if (!isWanted) {
            // Now the last change does not tell of the deleted sample any more.
            await add(to, `Next ${made.count}.wav`)
        }
        await loseAtRest(to)
        if (to.lab.has(name) && random.chance(0.5)) {
            const own = `own ${++made.count}`
            fs.renameSync(path.join(to.lab.folder, name), path.join(to.lab.folder, own))
            setApart(to, own)
            to.removed.add(name)
            await apply(to, {kind: 'record', paths: [own]})
        } else {
            await apply(to, {kind: 'record', paths: [name]})
        }
        tally.contested++
    }

    /** The audio that a merge lacked arrives, and is put in place without a change. */
    async function arrive(to: Station, from: Station): Promise<void> {
        const {head} = await to.library.status()
        deliver(from.lab, to.lab)
        await carryOut(to, library => library.finishPending())
        expect((await to.library.status()).head).toBe(head)
        to.lacking = new Set(Object.values(await listed(to.library)).filter(hash => !storedHere(to, hash)))
        await checkFolder(to)
        tally.arrived++
    }

    async function merge(to: Station, from: Station, withAudio: boolean): Promise<void> {
        if (withAudio) {
            deliver(from.lab, to.lab)
        }
        const {head, scan} = await to.library.status()
        await carryOut(to, mergeOf(from))
        const {head: after} = await to.library.status()
        if (after !== head) {
            const {change} = await to.library.show(after)
            tally[change.kind === 'merge' && change.parents[0] === head ? 'merged' : 'forwarded']++
            tally.withEdits += scan.edited.length > 0 ? 1 : 0
            tally.withoutAudio += to.lacking.size > 0 ? 1 : 0
            tally.withConflicts += (await (await openJournalOf(to.lab)).conflicts()).size > 0 ? 1 : 0
            if (to.lacking.size > 0 && random.chance(0.5)) {
                await arrive(to, from)
            }
        }
    }

    /** The owner accepts some of the conflicts as they are shown, which changes no sample. */
    async function settleSome(station: Station): Promise<void> {
        const {library} = station
        const {conflicts} = await library.status()
        if (conflicts.length > 0) {
            const before = await library.list()
            const {path: name} = random.pick(conflicts)
            await apply(station, {kind: 'resolve', path: name})
            expect(await library.list()).toEqual(before)
            tally.resolved += (await library.status()).conflicts.length < conflicts.length ? 1 : 0
        }
    }

    /** Some machines change the same sample, if all of them have one at the same path. */
    async function clash(some: readonly Station[]): Promise<void> {
        const [names, ...others] = await Promise.all(some.map(async ({library}) => Object.keys(await listed(library))))
        const shared = names.filter(name => others.every(there => there.includes(name)))
        if (shared.length === 0) {
            return
        }
        const name = random.pick(shared)
        const isMoved = random.chance(0.3)
        for (const station of some) {
            const to = `Moved ${++made.count}/${path.posix.basename(name)}`
            const {scan: {edited, unknown}} = await station.library.status()
            const isOwn = [...edited.map(edit => edit.path), ...unknown].includes(name)
                || (station.lab.has(name) && station.secret.has(station.lab.read(name)))
            if (!isMoved && !isOwn && station.lab.has(name)) {
                await editAt(station, name)
            }
            await apply(station, isMoved ? {kind: 'move', from: name, to} : {kind: 'record', paths: [name]})
        }
    }

    /** Every machine merges with every other, in a new order each time, until a whole round brings none anything. */
    async function mergeUntilNothingIsNew(pairs: readonly (readonly [Station, Station])[]): Promise<void> {
        for (let round = 0; round < 20; round++) {
            const left = [...pairs]
            let isNew = false
            while (left.length > 0) {
                const [[to, from]] = left.splice(random.below(left.length), 1)
                const {merged} = await to.library.mergeFrom(journalOf(from.lab), machineOf(from.lab))
                isNew = isNew || merged !== 'nothing-new'
            }
            if (!isNew) {
                return
            }
        }
        throw new Error('After 20 rounds of merges there is still something new')
    }

    for (let round = 0; round < 10; round++) {
        if (random.chance(0.2)) {
            await clash(random.chance(0.5) ? stations : randomPair())
        }
        if (random.chance(0.2)) {
            await swap(random.pick(stations))
        }
        if (random.chance(0.1)) {
            await bypass(...randomPair())
        }
        if (random.chance(0.2)) {
            await overtake(...randomPair())
        }
        if (random.chance(0.15)) {
            await contest(...randomPair())
        }
        if (random.chance(0.3)) {
            await settleSome(random.pick(stations))
        }
        if (random.chance(0.15)) {
            await loseAtRest(random.pick(stations))
        }
        const [station, other] = randomPair()
        const owner = createOwner(random, made, station, tally)
        for (let count = random.below(3); count > 0; count--) {
            await owner()
        }
        if (random.chance(0.4)) {
            await merge(station, other, random.chance(0.5))
        } else {
            const operation = await randomOperation(random, made, station)
            await apply(station, operation)
        }
    }

    // Everything is recorded and exchanged. The owner first moves away what is in the way of samples.
    for (const {lab, library} of stations) {
        // Shows the edits that kept their size and time.
        Object.keys(lab.snapshot()).forEach((name, index) => fs.utimesSync(path.join(lab.folder, name), 1e9 + index, 1e9 + index))
        for (const isMoved of [false, true]) {
            const {scan: {unknown}} = await library.status()
            if (isMoved) {
                removeEmptyFolders(lab.folder)
            }
            for (const name of isMoved ? unknown : []) {
                const content = lab.read(name)
                lab.remove(name)
                lab.write(`own ${++made.count}`, content)
            }
            await isAccepted(async () => library.apply(await library.plan({kind: 'record'})))
        }
    }
    const pairs = stations.flatMap(to => stations.filter(from => from !== to).map(from => [to, from] as const))
    pairs.forEach(([to, from]) => deliver(from.lab, to.lab))
    // A change that every machine takes in puts in place, on all, the audio that has come in the meantime.
    const {lab: lastLab, library: lastLibrary} = random.pick(stations)
    const last = lastLab.writeOutside('last', 'the last')
    await lastLibrary.apply(await lastLibrary.plan({kind: 'add', sources: [last], into: 'End'}))
    pairs.forEach(([to, from]) => deliver(from.lab, to.lab))
    await mergeUntilNothingIsNew(pairs)

    const journals = await Promise.all(stations.map(({lab}) => openJournalOf(lab)))
    const [agreed, ...others] = await Promise.all(journals.map(async journal =>
        ({head: await journal.head(), records: await journal.records(), conflicts: await journal.conflicts()})))
    others.forEach(other => expect(other).toEqual(agreed))
    tally.threeVersions += [...agreed.conflicts.values()].filter(({path: places = [], content = []}) =>
        Math.max(places.length, content.length) > 2).length
    const shown = await listed(stations[0].library)
    for (const station of stations) {
        const {lab, library} = station
        expect(await listed(library)).toEqual(shown)
        expect(hashes(lab.snapshot())).toEqual(shown)
        expect(await library.status()).toMatchObject(
            {pending: false, waiting: [], scan: {edited: [], unknown: [], missing: [], unsupported: []}})
        const recorded = await recordedContents(lab)
        expect(stations.flatMap(({precious}) => [...precious]).filter(content => !recorded.has(hashOf(content)))).toEqual([])
        await checkNothingLost(station)
    }
}

// In the usual three, everything happens that is to be checked.
const [first, count] = (process.env.SESSION_SEEDS ?? '300:3').split(':').map(Number)

test(`three machines that merge at random keep every edit and end alike (${count} seeds from ${first})`, async () => {
    const tally: Tally = {
        changed: 0, refused: 0, merged: 0, forwarded: 0, interrupted: 0, withoutAudio: 0, arrived: 0, withConflicts: 0, withEdits: 0,
        stateLost: 0, lostAtRest: 0, secret: 0, swapped: 0, basesChecked: 0, ownFilesChecked: 0,
        wrongButUncertain: 0, editsForgotten: 0, bypassed: 0, overtaken: 0, contested: 0, resolved: 0, threeVersions: 0,
        originsUnknown: 0, basesSkipped: 0, plansSkipped: 0,
    }
    const original: Contents = {'k.wav': 'first', 'A/k.wav': 'the second', 'A/B/l.wav': 'the second', 'C/m': 'fourth one', 'l.wav': 'first'}
    for (let seed = first; seed < first + count; seed++) {
        const labs: LibraryLab[] = [createLibraryLab()]
        try {
            await labs[0].init(original, {settleMs: 0})
            labs.push(createTwin(labs[0]), createTwin(labs[0], 'desktop'))
            const stations = await Promise.all(labs.map(async (lab): Promise<Station> => ({
                lab, library: await lab.open(), precious: new Set(Object.values(original)), removed: new Set(), lacking: new Set(),
                secret: new Set(), origins: new Map(), hasLostState: false,
            })))
            await session(seed, stations, tally)
        } catch (e) {
            throw new Error(`Seed ${seed} (SESSION_SEEDS=${seed}:1): ${e instanceof Error ? e.stack : String(e)}`)
        } finally {
            labs.forEach(lab => lab.cleanUp())
        }
    }
    if (process.env.SESSION_SEEDS) {
        console.log(tally)
    } else {
        // What could not be checked need not happen, but must stay a small part.
        const {originsUnknown, basesSkipped, plansSkipped, ...wanted} = tally
        Object.entries(wanted).forEach(([what, times]) => expect({what, happened: times > 0}).toEqual({what, happened: true}))
        expect(basesSkipped).toBeLessThan((tally.basesChecked + tally.ownFilesChecked) / 10)
    }
}, 60000 + count * 90000)
