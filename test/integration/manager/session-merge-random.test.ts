/**
 * Random sessions with two machines that change one library and merge at random, without all the audio, stopped at
 * random steps or killed at random file operations, while their owners edit files that are not recorded. Some files
 * hold the same audio, and some trade places.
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
    checkBases, checkFolder, checkNothingLost, checkPlan, editsOutOfPlace, inode, openJournalOf, originOf, recordedContents, Station,
    storedHere, Tally,
} from "./session-checks"
import {createTwin, deliver, journalOf, machineOf, stateOf} from "./twin-lab"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FOLDERS = ['', 'A', 'A/B', 'C']
const NAMES = ['k.wav', 'l.wav', 'm', 'B']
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

function createOwner(random: Random, made: {count: number}, station: Station, tally: Tally): () => Promise<void> {
    const {lab, library, precious, secret, origins, removed} = station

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

    /** Writes over a file, and notes what it was. */
    async function edit(name: string, content: string, isSecret = false): Promise<void> {
        const file = path.join(lab.folder, name)
        const old = lab.read(name)
        const {waiting, pending, scan: {unknown}} = await library.status()
        const isRecorded = (await recordedContents(lab)).has(hashOf(old))
        const sample = (await library.list(name)).find(record => record.path === name && record.content.hash === hashOf(old))
        const isOfTool = !pending && !waiting.includes(name) && !unknown.includes(name)
        const origin = !isRecorded ? originOf(station, file)
            : sample && isOfTool ? {id: sample.id, hash: sample.content.hash, isSure: true} : null
        await giveUp(name)
        if (isSecret) {
            lab.editSecretly(name, content)
            secret.add(content)
            tally.secret++
        } else {
            lab.write(name, content)
        }
        precious.add(content)
        origins.delete(inode(file))
        if (origin) {
            origins.set(inode(file), {...origin, content})
        }
    }

    return async () => {
        const present = Object.keys(lab.snapshot())
        const kind = random.below(9)
        if (kind === 8) {
            const content = `alike ${++made.count} by the owner`
            for (const name of present.filter(() => random.chance(0.5))) {
                await edit(name, content)
            }
        } else if (kind < 5 && present.length > 0) {
            const name = random.pick(present)
            const {length} = lab.read(name)
            const isSecret = kind === 0 && length > 5
            await edit(name, isSecret ? `${++made.count}`.padStart(length, 's') : `edit ${++made.count} by the owner`, isSecret)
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

async function session(seed: number, stations: readonly [Station, Station], tally: Tally): Promise<void> {
    const random = createRandom(seed)
    const made = {count: 0}
    const mergeOf = (from: Station): Work => library => library.mergeFrom(journalOf(from.lab), machineOf(from.lab))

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
        await checkPlan(station, plan)
        return library.apply(plan)
    })

    /** The state is gone or cut short. */
    function loseState(station: Station, outOfPlace: readonly number[]): void {
        const file = stateOf(station.lab)
        if (fs.existsSync(file) && random.chance(0.5)) {
            fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2))
        } else {
            fs.rmSync(file, {force: true})
        }
        outOfPlace.forEach(file => station.origins.delete(file))
        station.origins.forEach((origin, file) => station.origins.set(file, {...origin, isSure: false}))
        tally.stateLost++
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

    function editSample({lab, precious, origins}: Station, {id, path: name, content: {hash}}: SampleRecord): void {
        const content = `edit ${++made.count} by the owner`
        lab.write(name, content)
        precious.add(content)
        origins.set(inode(path.join(lab.folder, name)), {content, id, hash, isSure: true})
    }

    /** A newer version of a sample arrives while its file has an edit of the old one, which is recorded later. */
    async function overtake(to: Station, from: Station): Promise<void> {
        const sample = await sameOnBoth(to, from)
        if (sample !== undefined) {
            editSample(from, sample)
            await apply(from, {kind: 'record', paths: [sample.path]})
            editSample(to, sample)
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
            editSample(station, sample)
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
            {version: 1, kind: 'merge', machine: machineOf(to.lab), summary: 'merge'})
        tally.bypassed++
        await carryOut(to, library => library.finishPending())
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
                || (station.lab.has(name) && station.secret.has(station.lab.read(name)))
            if (!isMoved && !isOwn && station.lab.has(name)) {
                station.origins.delete(inode(path.join(station.lab.folder, name)))
                const content = `edit ${++made.count} by the owner`
                station.lab.write(name, content)
                station.precious.add(content)
            }
            await apply(station, isMoved ? {kind: 'move', from: name, to} : {kind: 'record', paths: [name]})
        }
    }

    for (let round = 0; round < 10; round++) {
        if (random.chance(0.2)) {
            await clash()
        }
        if (random.chance(0.2)) {
            await swap(random.pick(stations))
        }
        if (random.chance(0.1)) {
            const [to, from] = random.chance(0.5) ? stations : [stations[1], stations[0]]
            await bypass(to, from)
        }
        if (random.chance(0.2)) {
            const [to, from] = random.chance(0.5) ? stations : [stations[1], stations[0]]
            await overtake(to, from)
        }
        if (random.chance(0.3)) {
            await settleSome(random.pick(stations))
        }
        const index = random.below(2)
        const station = stations[index]
        const owner = createOwner(random, made, station, tally)
        for (let count = random.below(3); count > 0; count--) {
            await owner()
        }
        if (random.chance(0.4)) {
            await merge(station, stations[1 - index], random.chance(0.5))
        } else {
            const operation = await randomOperation(random, made, station)
            await apply(station, operation)
        }
    }

    // Everything is recorded and exchanged. The owner first moves away what is in the way of samples.
    const [one, two] = stations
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

// In these three, everything happens that is counted.
const [first, count] = (process.env.SESSION_SEEDS ?? '1:3').split(':').map(Number)

test(`two machines that merge at random keep every edit and end alike (${count} seeds from ${first})`, async () => {
    const tally: Tally = {
        changed: 0, refused: 0, merged: 0, forwarded: 0, interrupted: 0, withoutAudio: 0, withConflicts: 0, withEdits: 0,
        stateLost: 0, secret: 0, swapped: 0, basesChecked: 0, bypassed: 0, overtaken: 0, resolved: 0,
    }
    const original: Contents = {'k.wav': 'first', 'A/k.wav': 'the second', 'A/B/l.wav': 'the second', 'C/m': 'fourth one', 'l.wav': 'first'}
    for (let seed = first; seed < first + count; seed++) {
        const labs: LibraryLab[] = [createLibraryLab()]
        try {
            await labs[0].init(original, {settleMs: 0})
            labs.push(createTwin(labs[0]))
            const [one, two] = await Promise.all(labs.map(async (lab): Promise<Station> => ({
                lab, library: await lab.open(), precious: new Set(Object.values(original)), removed: new Set(), lacking: new Set(),
                secret: new Set(), origins: new Map(),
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
}, 60000 + count * 90000)
