/**
 * Random sessions with two machines that change one library and merge at random, without all the audio, stopped at
 * random steps or killed at random file operations, while their owners edit files that are not recorded.
 * SESSION_SEEDS=<first>:<count> runs other seeds than the usual ones.
 */
import fs from "node:fs"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {Journal, openJournal} from "@/manager/journal/git-journal"
import {ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {ContentHash, Operation} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {Contents, createLibraryLab, filesIn, hashes, isStop, LibraryLab, listed, runner, stoppingAt} from "./library-lab"
import {createRandom, Random} from "./random"
import {hashOf} from "./sample-folder"
import {createTwin, deliver, journalOf, machineOf, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FOLDERS = ['', 'A', 'A/B', 'C']
const NAMES = ['k.wav', 'l.wav', 'm', 'B']
const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
/** What an operation may be refused with. A merge may not be refused at all. */
const REFUSALS = ['PATH_TAKEN', 'UNRECORDED_EDITS', 'NOTHING_TO_DO', 'NOT_FOUND', 'BAD_PATH', 'MISSING_CONTENT']

/** What the sessions showed, so that the test can tell whether it tested anything. */
interface Tally {
    changed: number
    refused: number
    merged: number
    forwarded: number
    interrupted: number
    withoutAudio: number
    withConflicts: number
    withEdits: number
    stateLost: number
}

/** A machine, and what the test knows of it. */
interface Station {
    readonly lab: LibraryLab
    readonly library: SampleLibrary
    /** Contents that its owner has made and not destroyed. */
    readonly precious: Set<string>
    /** Files that the owner removed and that no change had a chance to put back. */
    removed: Set<string>
    /** Contents that the store lacked when the folder last followed the journal. */
    lacking: ReadonlySet<ContentHash>
}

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

const openJournalOf = (lab: LibraryLab): Promise<Journal> =>
    openJournal(runner, journalOf(lab), {id: machineOf(lab), name: 'test'}, () => new Date())

async function recordedContents(lab: LibraryLab): Promise<ReadonlySet<ContentHash>> {
    return new Set((await (await openJournalOf(lab)).contents()).keys())
}

/** Whatever the owner made is still in a file, or is in the history and in the store. */
async function checkNothingLost({lab, precious}: Station, isKilled = false): Promise<void> {
    const aside = path.join(lab.data, 'aside')
    const held = new Set([...Object.values(lab.snapshot()),
        ...isKilled && fs.existsSync(aside) ? Object.values(filesIn(aside)) : []])
    const recorded = await recordedContents(lab)
    const lost = [...precious].filter(content =>
        !held.has(content) && !(recorded.has(hashOf(content)) && lab.isStored(content)))
    expect(lost).toEqual([])
}

const storedHere = ({lab}: Station, hash: ContentHash): boolean =>
    fs.existsSync(path.join(lab.data, 'store', hash.slice(0, 2), hash))

/** The folder holds what the library shows, but for what is reported, and that for a reason. */
async function checkFolder(station: Station): Promise<void> {
    const {lab, library, removed, lacking} = station
    const {pending, waiting, lastCopies, scan: {edited, unknown, missing, unsupported}} = await library.status()
    expect({pending, lastCopies, unsupported}).toEqual({pending: false, lastCopies: [], unsupported: []})
    const files = lab.snapshot()
    const wanted = await listed(library)
    const owners = new Set([...edited.map(edit => edit.path), ...unknown])
    const waits = new Set(waiting)
    for (const [name, hash] of Object.entries(wanted)) {
        const found = name in files ? hashOf(files[name]) : null
        const isExplained = found === hash || owners.has(name)
            // Only the owner's own files, or a lack of audio, may keep the tool from putting a sample in its place.
            || (waits.has(name) && (owners.size > 0 || lacking.size > 0)) || (found === null && removed.has(name))
        expect({name, found, isExplained}).toEqual({name, found, isExplained: true})
    }
    for (const name of Object.keys(files).filter(name => !(name in wanted))) {
        // A sample whose place is taken by a file of the owner waits where it was, and so may a deleted one.
        expect({name, isExplained: owners.has(name) || (waits.size > 0 && owners.size > 0)}).toEqual({name, isExplained: true})
    }
    missing.forEach(name => expect({name, isOwn: removed.has(name)}).toEqual({name, isOwn: true}))
}

function createOwner(random: Random, made: {count: number}, {lab, precious, removed}: Station): () => Promise<void> {
    /** The owner destroys what a file holds, unless it is recorded or elsewhere. */
    async function giveUp(name: string): Promise<void> {
        const content = lab.read(name)
        const elsewhere = Object.entries(lab.snapshot()).some(([other, held]) => other !== name && held === content)
        // Audio that was stored for a change that was never recorded does not count.
        if (!elsewhere && !(await recordedContents(lab)).has(hashOf(content))) {
            precious.delete(content)
        }
    }

    function hasRoom(name: string): boolean {
        const parents = name.split('/').slice(0, -1).map((_, index, all) => all.slice(0, index + 1).join('/'))
        return !lab.has(name)
            && parents.every(dir => !lab.has(dir) || fs.statSync(path.join(lab.folder, dir)).isDirectory())
    }

    return async () => {
        const present = Object.keys(lab.snapshot())
        const kind = random.below(8)
        if (kind < 5 && present.length > 0) {
            const name = random.pick(present)
            const content = `edit ${++made.count} by the owner`
            await giveUp(name)
            lab.write(name, content)
            precious.add(content)
        } else if (kind === 5 && present.length > 0) {
            const name = random.pick(present)
            await giveUp(name)
            lab.remove(name)
            removed.add(name)
        } else {
            const name = path.posix.join(random.pick(FOLDERS), random.pick(NAMES))
            if (hasRoom(name)) {
                const content = `new ${++made.count} by the owner`
                lab.write(name, content)
                precious.add(content)
            }
        }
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

async function session(seed: number, stations: readonly [Station, Station], tally: Tally): Promise<void> {
    const random = createRandom(seed)
    const made = {count: 0}
    const mergeOf = (from: Station): Work => library => library.mergeFrom(journalOf(from.lab), machineOf(from.lab))

    /** Does the work, perhaps with an interruption, after which another program finishes it. */
    async function carryOut(station: Station, work: Work): Promise<void> {
        const {lab, library} = station
        const {head} = await library.status()
        const removedBefore = station.removed
        station.removed = new Set()
        const owner = createOwner(random, made, station)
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
                if (random.chance(0.5)) {
                    await owner()
                }
                if (random.chance(0.2)) {
                    fs.rmSync(stateOf(lab), {force: true})
                    tally.stateLost++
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
        }
    }

    /** Both machines change the same sample, if both have one at the same path. */
    async function clash(): Promise<void> {
        const there = new Set(Object.keys(await listed(stations[1].library)))
        const both = Object.keys(await listed(stations[0].library)).filter(name => there.has(name))
        if (both.length === 0) {
            return
        }
        const name = random.pick(both)
        const isMoved = random.chance(0.3)
        for (const station of stations) {
            const to = `Moved ${++made.count}/${path.posix.basename(name)}`
            const {scan: {edited, unknown}} = await station.library.status()
            const isOwn = [...edited.map(edit => edit.path), ...unknown].includes(name)
            if (!isMoved && !isOwn && station.lab.has(name)) {
                const content = `edit ${++made.count} by the owner`
                station.lab.write(name, content)
                station.precious.add(content)
            }
            await carryOut(station, async library => library.apply(await library.plan(
                isMoved ? {kind: 'move', from: name, to} : {kind: 'record', paths: [name]})))
        }
    }

    for (let round = 0; round < 10; round++) {
        if (random.chance(0.2)) {
            await clash()
        }
        const index = random.below(2)
        const station = stations[index]
        const owner = createOwner(random, made, station)
        for (let count = random.below(3); count > 0; count--) {
            await owner()
        }
        if (random.chance(0.4)) {
            await merge(station, stations[1 - index], random.chance(0.5))
        } else {
            const operation = await randomOperation(random, made, station)
            await carryOut(station, async library => library.apply(await library.plan(operation)))
        }
    }

    // Everything is recorded and exchanged. The owner first moves away what is in the way of samples.
    const [one, two] = stations
    for (const {lab, library} of stations) {
        for (const isMoved of [false, true]) {
            const {scan: {unknown}} = await library.status()
            for (const name of isMoved ? unknown : []) {
                const content = lab.read(name)
                lab.remove(name)
                lab.write(`own ${++made.count}`, content)
            }
            await isAccepted(async () => library.apply(await library.plan({kind: 'record'})))
        }
    }
    deliver(one.lab, two.lab)
    deliver(two.lab, one.lab)
    await mergeOf(two)(one.library)
    // A change of its own puts in place, on both, the audio that has come in the meantime.
    const last = one.lab.writeOutside('last', 'the last')
    await one.library.apply(await one.library.plan({kind: 'add', sources: [last], into: 'End'}))
    deliver(one.lab, two.lab)
    await mergeOf(one)(two.library)

    const shown = await listed(one.library)
    expect(await listed(two.library)).toEqual(shown)
    for (const station of stations) {
        const {lab, library} = station
        expect(hashes(lab.snapshot())).toEqual(shown)
        expect(await library.status()).toMatchObject(
            {pending: false, waiting: [], scan: {edited: [], unknown: [], missing: [], unsupported: []}})
        const recorded = await recordedContents(lab)
        expect([...one.precious, ...two.precious].filter(content => !recorded.has(hashOf(content)))).toEqual([])
        await checkNothingLost(station)
    }
}

const [first, count] = (process.env.SESSION_SEEDS ?? '1:3').split(':').map(Number)

test(`two machines that merge at random keep every edit and end alike (${count} seeds from ${first})`, async () => {
    const tally: Tally = {
        changed: 0, refused: 0, merged: 0, forwarded: 0, interrupted: 0, withoutAudio: 0, withConflicts: 0, withEdits: 0,
        stateLost: 0,
    }
    const original: Contents = {'k.wav': 'first', 'A/k.wav': 'the second', 'A/B/l.wav': 'the second', 'C/m': 'fourth one'}
    for (let seed = first; seed < first + count; seed++) {
        const labs: LibraryLab[] = [createLibraryLab()]
        try {
            await labs[0].init(original, {settleMs: 0})
            labs.push(createTwin(labs[0]))
            const [one, two] = await Promise.all(labs.map(async (lab): Promise<Station> => ({
                lab, library: await lab.open(), precious: new Set(Object.values(original)), removed: new Set(), lacking: new Set(),
            })))
            await session(seed, [one, two], tally)
        } catch (e) {
            throw new Error(`Seed ${seed} (SESSION_SEEDS=${seed}:1): ${e instanceof Error ? e.stack : String(e)}`)
        } finally {
            labs.forEach(lab => lab.cleanUp())
        }
    }
    if (process.env.SESSION_SEEDS) {
        console.log(tally)
    } else {
        Object.entries(tally).forEach(([what, times]) => expect({what, happened: times > 0}).toEqual({what, happened: true}))
    }
}, 60000 + count * 30000)
