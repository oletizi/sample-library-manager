/** What must be true of the machines of a random session after every step, whatever happened in it. All of it is read from outside. */
import path from "node:path"
import fs from "node:fs"
import {CommandRunner} from "@/manager/process"
import {SyncReport} from "@/manager/sync/types"
import {ChangeId, ContentHash, LibraryPath} from "@/manager/types"
import {hashOf} from "../manager/sample-folder"
import {Fleet, OwnFile, Station} from "./fleet"
import {audioOf, judgeFolder, mayHaveTrouble, noteShared, touches, unsentOf} from "./fleet-excuses"
import {checkMetadata} from "./fleet-metadata"
import {belongingOf, checkGone, checkHolding, checkLetGo, checkUnsettled, mayBeGone, neededBy, stillNeededBy, Store, storeIn, Stores, storesOf} from "./fleet-part"
import {claimed, contains, filesBelow, headOf, MAIN, noted, refs, sampleHistories, samples, stored, versions} from "./fleet-reading"

/** After a change that a machine made alone: what its owner has not recorded, and may have gone along with a sample, is there. */
export function checkOwners(station: Station, fleet: Fleet): void {
    checkOwn(station, fleet, storesOf(fleet))
    forgetRemoved(station)
}

/** Whether the program takes a content for held: it goes by the size, as it says, and reads only what it has noted as damaged. */
function holds(station: Station, store: Store, hash: ContentHash, {texts}: Pick<Fleet, 'texts'>): boolean {
    const found = store.get(hash)
    return found?.size === Buffer.byteLength(textOf(hash, texts)) && (found.isSound || !noted(station.lab).has(hash))
}

function textOf(hash: ContentHash, texts: Fleet['texts']): string {
    const text = texts.get(hash)
    if (text === undefined) {
        throw new Error(`The session has not noted the content ${hash}`)
    }
    return text
}

const soundIn = (store: Store): ReadonlySet<ContentHash> => new Set([...store].filter(([, {isSound}]) => isSound).map(([hash]) => hash))

/** Nothing damaged is ever in a store that the test has not damaged there, and nothing sound is ever lost from one that was not let go of. */
function checkStore(station: Station, fleet: Fleet, stores: Stores): void {
    const {name, known: {sound, damaged, ever}} = station
    checkGone(station, fleet, stores)
    const store = storeIn(stores, station)
    const isSound = soundIn(store)
    damaged.forEach(hash => {
        if (isSound.has(hash)) {
            damaged.delete(hash)
        }
    })
    expect({name, bad: [...store.keys()].filter(hash => !isSound.has(hash) && !damaged.has(hash))}).toEqual({name, bad: []})
    expect({name, lost: [...sound].filter(hash => !isSound.has(hash) && !damaged.has(hash))}).toEqual({name, lost: []})
    // A damaged one is only replaced by a sound one.
    expect({name, removed: [...damaged].filter(hash => !store.has(hash))}).toEqual({name, removed: []})
    isSound.forEach(hash => [sound, ever].forEach(set => set.add(hash)))
}

/** By the name as it is written: a disk that takes no notice of letter case gives a file by another name too. */
const contentAt = ({lab}: Station, name: string): string | null => new Map(Object.entries(lab.snapshot())).get(name) ?? null

/** Whether a program that was killed has put a file with this content aside. */
const isAside = ({lab}: Station, content: string): boolean =>
    filesBelow(lab, 'aside').some(name => fs.readFileSync(path.join(lab.data, 'aside', name), 'utf8') === content)

/**
 * What the owner has not recorded is still in its file, byte for byte. That is where it was, or an edit has gone where its sample went.
 * If the sample was moved and is deleted by now, one sync can have merged the move first, and the file stays where that took it.
 * Only where a program was killed it can be put aside until the next one goes on: in the end nothing is left there. Once it is in the
 * history and sound in the store, or was let go of rightly after that, it is not looked after any more.
 */
function checkOwn(station: Station, fleet: Fleet, stores: Stores): void {
    const {name, lab, wasStopped, known: {own}} = station
    const store = storeIn(stores, station)
    const recorded = versions(lab)
    const pathOf = new Map(samples(lab).map(({id, path: at}) => [id, at]))
    for (const [at, file] of [...own]) {
        const hash = hashOf(file.content)
        if (recorded.has(hash) && (store.get(hash)?.isSound || (!store.has(hash) && mayBeGone(station, fleet, stores, hash)))) {
            own.delete(at)
            continue
        }
        const now = file.sample === null ? undefined : pathOf.get(file.sample)
        const places = file.sample === null || now !== undefined ? [] : sampleHistories(lab, headOf(lab)).get(file.sample)?.paths ?? []
        const found = [at, ...now === undefined ? places : [now]].find(place => contentAt(station, place) === file.content)
        if (found === undefined && wasStopped && isAside(station, file.content)) {
            fleet.count('unrecorded, and aside after a kill')
            continue
        }
        if (found === undefined) {
            const elsewhere = Object.entries(lab.snapshot()).filter(([, content]) => content === file.content).map(([place]) => place)
            throw new Error(`${name} has lost what its owner did not record in ${at}: ${JSON.stringify(file.content)}. `
                + `There is ${JSON.stringify(contentAt(station, at))} now. The sample is at ${now}. Found elsewhere: ${elsewhere.join(', ')}`)
        }
        if (found !== at) {
            own.delete(at)
            own.set(found, file)
        }
    }
}

/** Whatever a machine has newly written down as held by an archive, that archive has, whole, at this moment. */
function checkClaims(station: Station, {stations}: Fleet, stores: Stores): void {
    const {lab, known: {claims}} = station
    for (const archive of stations.filter(each => each.isArchive)) {
        const {id} = archive.lab
        const earlier = claims.get(id) ?? new Set()
        const now = claimed(lab, id)
        const store = storeIn(stores, archive)
        const untrue = [...now].filter(hash => !earlier.has(hash) && !store.get(hash)?.isSound && !archive.known.damaged.has(hash))
        expect({who: station.name, archive: archive.name, untrue}).toEqual({who: station.name, archive: archive.name, untrue: []})
        claims.set(id, now)
    }
}

/** Nothing that was recorded on a machine ever leaves its history. */
function checkHistory({name, lab, known}: Station): void {
    const [head, earlier] = [headOf(lab), known.head]
    expect({name, head, hasEarlier: earlier === null || contains(lab, head, earlier)}).toEqual({name, head, hasEarlier: true})
    known.head = head
}

/** What the history of any machine names is on some machine, or on its way, unless it was lost with a machine that alone had it. */
function checkNothingLost({stations, lostWith}: Fleet, stores: Stores): void {
    const there = new Set(stations.flatMap(station => [...audioOf(station, storeIn(stores, station))]))
    for (const {name, lab} of stations) {
        const lost = [...versions(lab)].filter(hash => !there.has(hash) && !lostWith.has(hash))
        expect({name, lostWithoutReason: lost}).toEqual({name, lostWithoutReason: []})
    }
}

/** What an owner has removed by hand is no longer excused once it is there again. */
function forgetRemoved({lab, known: {removed}}: Station): void {
    if (removed.size > 0) {
        const files = lab.snapshot()
        samples(lab).filter(({id, path: at}) => removed.has(id) && at in files).forEach(({id}) => removed.delete(id))
    }
}

/** After every step. Gives the stores as they are now. */
export function checkAlways(fleet: Fleet): Stores {
    const stores = storesOf(fleet)
    fleet.stations.forEach(station => checkStore(station, fleet, stores))
    for (const station of fleet.stations) {
        checkHistory(station)
        checkOwn(station, fleet, stores)
        checkClaims(station, fleet, stores)
        forgetRemoved(station)
    }
    checkMetadata(fleet)
    checkNothingLost(fleet, stores)
    noteShared(fleet)
    return stores
}

/**
 * What a machine has delivered never names audio that it had and did not deliver. That is so after a sync that was killed at any moment too, if
 * no audio went wrong on the way.
 */
export function checkAudioCameFirst(from: Station, fleet: Fleet, stores: Stores, delivered: ReadonlyMap<Station, ChangeId | undefined>): void {
    const ours = storeIn(stores, from)
    for (const to of fleet.stations.filter(other => other !== from)) {
        const change = deliveredTo(to, from)
        if (change !== undefined && change !== delivered.get(to) && contains(from.lab, MAIN, change)) {
            const store = storeIn(stores, to)
            const without = [...stillNeededBy(fleet, to, from, change)].filter(hash => ours.get(hash)?.isSound && !store.has(hash))
            expect({from: from.name, to: to.name, without}).toEqual({from: from.name, to: to.name, without: []})
        }
    }
}

export interface Watching {
    readonly runner: CommandRunner
    /** Fails if history went to a machine before audio that it needs, unless that is told as audio that did not get there. */
    check(report: SyncReport): void
}

/** Looks, at the moment when a sync begins to push history, whether the audio that it names is there already. */
export function watchingOrder(from: Station, fleet: Fleet, given: CommandRunner): Watching {
    const {stations} = fleet
    const early: {readonly to: string; readonly hash: ContentHash}[] = []
    function look(args: readonly string[]): void {
        const [, head] = args.map(arg => /^([0-9a-f]{40}):refs\/inbox\//.exec(arg)).find(found => found !== null) ?? []
        const to = stations.find(({name}) => args.some(arg => arg.includes(name)))
        if (head === undefined || to === undefined) {
            throw new Error(`Not a push that the test understands: ${args.join(' ')}`)
        }
        const [ours, theirs] = [stored(from.lab), stored(to.lab)]
        early.push(...[...stillNeededBy(fleet, to, from, head)].filter(hash => ours.get(hash)?.isSound && !theirs.has(hash)).map(hash => ({to: to.name, hash})))
    }
    return {
        runner: {
            run(command, args, options) {
                if (args.includes('push')) {
                    look(args)
                }
                return given.run(command, args, options)
            },
        },
        check({machines}) {
            const isTold = new Set(machines.filter(({audioUnconfirmed}) => audioUnconfirmed > 0).map(({address}) => address))
            expect({from: from.name, early: early.filter(({to}) => !isTold.has(to))}).toEqual({from: from.name, early: []})
        },
    }
}

export const deliveredTo = (to: Station, {lab: {id}}: Station): ChangeId | undefined => refs(to.lab).get(`refs/machines/${id}`)

export const deliveries = (from: Station, {stations}: Fleet): ReadonlyMap<Station, ChangeId | undefined> =>
    new Map(stations.filter(other => other !== from).map(to => [to, deliveredTo(to, from)]))

function countNew(before: Store, now: Store): number {
    return [...now].filter(([hash, {isSound}]) => isSound && !before.get(hash)?.isSound).length
}

/** What each machine has recorded. */
export type Heads = ReadonlyMap<Station, ChangeId>

export const headsOf = ({stations}: Fleet): Heads => new Map(stations.map(station => [station, headOf(station.lab)]))

/** How things are before a sync. */
export interface Earlier {
    readonly stores: Stores
    readonly heads: Heads
    /** What each machine had, with what lay there on its way into the store. */
    readonly audio: ReadonlyMap<Station, ReadonlySet<ContentHash>>
    /** What the owner of the machine that syncs has not recorded. */
    readonly own: ReadonlyMap<LibraryPath, OwnFile>
    /** The machines with which there may be trouble. */
    readonly doubtful: ReadonlySet<Station>
    /** What each machine had written down as damaged of its own audio, by its name. */
    readonly noted: ReadonlyMap<string, ReadonlySet<ContentHash>>
    /** Whether nothing else happens on any machine during the sync. */
    readonly isSteady: boolean
}

/** `isDisturbed`: the test does something to the sync, or what it has stopped may still run. */
export function earlierOf(from: Station, fleet: Fleet, isDisturbed: boolean, isSteady: boolean): Earlier {
    const {stations} = fleet
    const stores = storesOf(fleet)
    return {
        isSteady, stores, heads: headsOf(fleet), own: new Map(from.known.own),
        audio: new Map(stations.map(station => [station, audioOf(station, storeIn(stores, station))])),
        noted: new Map(stations.map(({name, lab}) => [name, noted(lab)])),
        doubtful: new Set(stations.filter(to => to !== from && (isDisturbed || mayHaveTrouble(from, to)))),
    }
}

/**
 * Everything that a sync says is compared with what the machines have at this moment. `spoiled` is the audio that the test has damaged on
 * its way to this machine in this very sync.
 */
export function checkReport(from: Station, report: SyncReport, fleet: Fleet, earlier: Earlier, stores: Stores,
                            spoiled: ReadonlySet<ContentHash> = new Set()): void {
    const {stores: before, heads, own, doubtful, noted: notedBefore, isSteady} = earlier
    const {stations} = fleet
    const ours = storeIn(stores, from)
    const reached: Station[] = []
    // What came in the place of a damaged copy can have been let go of at once, and if things change meanwhile, anything that came.
    const replaced = [...storeIn(before, from)].filter(([hash, {isSound}]) => !isSound && !ours.has(hash)).length
    const cameAndWent = isSteady ? replaced : report.released.files
    for (const outcome of report.machines.filter(({address}) => address !== '')) {
        const {address, problem, audioFetched, audioSent, audioUnconfirmed} = outcome
        const to = stations.find(({name}) => name === address)
        if (to === undefined) {
            throw new Error(`The sync tells of ${address}, which is no machine here`)
        }
        const theirs = storeIn(stores, to)
        if (!doubtful.has(to)) {
            expect({from: from.name, address, problem}).toEqual({from: from.name, address, problem: null})
        }
        if (outcome.reached) {
            reached.push(to)
        }
        const said = {
            address, problem, delivered: outcome.delivered && deliveredTo(to, from) === report.head,
            applied: outcome.applied && contains(to.lab, headOf(to.lab), report.head),
            sent: Math.min(audioSent, countNew(storeIn(before, to), theirs)),
            fetched: Math.min(audioFetched, countNew(storeIn(before, from), ours) + cameAndWent),
            isTold: problem !== null || (outcome.reached && outcome.delivered && outcome.received && audioUnconfirmed === 0),
        }
        expect(said).toEqual({
            address, problem, delivered: outcome.delivered, applied: outcome.applied, sent: audioSent, fetched: audioFetched, isTold: true,
        })
        if (outcome.received) {
            // What it had when the sync began. It can have delivered more since by itself.
            const head = heads.get(to)
            expect({address, isMerged: head !== undefined && contains(from.lab, report.head, head)}).toEqual({address, isMerged: true})
        }
        // An archive tells what it lacks, and is sent that, before it is asked to read what may go. If it finds a copy damaged only by that, the next
        // sync sends it. No loss can hide here: ours has to be there still, and to have been found damaged before the sync is no excuse.
        const isFoundLate = (hash: ContentHash): boolean => to.isArchive && to.known.damaged.has(hash) && !notedBefore.get(address)?.has(hash)
            && ours.has(hash) && belongingOf(fleet, from).idle.has(hash)
        if (problem === null && to.isArchive) {
            const list = claimed(from.lab, to.lab.id)
            // A third machine that syncs at the same time can send the archive something after it was asked. Too much is never on the list.
            const wrong = [...versions(from.lab, report.head)].filter(hash => list.has(hash)
                ? !holds(to, theirs, hash, fleet) && !isFoundLate(hash) : isSteady && holds(to, theirs, hash, fleet))
            expect({from: from.name, archive: address, wrong}).toEqual({from: from.name, archive: address, wrong: []})
        }
        // With another sync at the same time, it can also have read its copy, and found it damaged, only after this one had asked what it lacks.
        const isFoundMeanwhile = (hash: ContentHash): boolean => !isSteady && to.known.damaged.has(hash) && !notedBefore.get(address)?.has(hash)
        if (problem === null) {
            const without = [...stillNeededBy(fleet, to, from, report.head)]
                .filter(hash => ours.get(hash)?.isSound && !holds(to, theirs, hash, fleet) && !isFoundLate(hash) && !isFoundMeanwhile(hash))
            expect({from: from.name, to: address, without}).toEqual({from: from.name, to: address, without: []})
        }
    }
    // What a third machine has brought there at the same time can have come too late.
    const throughout = isSteady ? [stores] : [before, stores]
    // Nobody could give whole what was damaged on its way, whatever they have. It is told as trouble too.
    checkMissing(from, report, fleet, stores, isSteady, hash => !spoiled.has(hash)
        && reached.some(station => throughout.every(at => storeIn(at, station).get(hash)?.isSound)))
    checkLetGo(from, report, fleet, earlier, stores, reached)
    checkUnsettled(from, fleet, report.unsettledRules, report.head)
    if (report.kept.length > 0) {
        const unsound = new Set([...versions(from.lab)].filter(hash => !ours.get(hash)?.isSound))
        const {mayKeep} = judgeFolder(from, fleet, unsound, own)
        expect({name: from.name, keptWithoutReason: report.kept.filter(name => !mayKeep(name))}).toEqual({name: from.name, keptWithoutReason: []})
    }
}

/** What is told as missing is not sound here, and no machine that was reached had it so. What lacks here is told as missing or as trouble with a machine. */
function checkMissing(from: Station, report: SyncReport, fleet: Fleet, stores: Stores, isSteady: boolean,
                      wasThere: (hash: ContentHash) => boolean): void {
    const ours = storeIn(stores, from)
    const shown = samples(from.lab, report.head)
    const told = new Set([...report.missingOldVersions, ...shown.filter(({path: at}) => report.missing.includes(at)).map(({hash}) => hash)])
    const wrongly = [...told].filter(wasThere)
    expect({name: from.name, wrongly}).toEqual({name: from.name, wrongly: []})
    const isQuiet = report.machines.every(({problem}) => problem === null)
    if (isQuiet || isSteady) {
        expect({name: from.name, wrong: [...told].filter(hash => ours.get(hash)?.isSound)}).toEqual({name: from.name, wrong: []})
    }
    if (isQuiet) {
        const {own, removed, damaged} = from.known
        const lacking = [...neededBy(fleet, from, from, report.head)].filter(hash => !holds(from, ours, hash, fleet))
        // A copy that is damaged with its size kept is found when a sample needs it, or by `check`.
        const files = from.lab.snapshot()
        const isEdited = new Set([...own.values()].map(({sample}) => sample))
        const {holds: belongs} = belongingOf(fleet, from)
        const waiting = samples(from.lab, headOf(from.lab)).filter(({id, path: at, hash}) =>
            belongs(at) && damaged.has(hash) && !removed.has(id) && !isEdited.has(id) && hashOf(files[at] ?? '') !== hash).map(({hash}) => hash)
        expect({name: from.name, untold: [...lacking, ...waiting].filter(hash => !told.has(hash))}).toEqual({name: from.name, untold: []})
    }
}

/** What `status` says of the owner's files and of other machines, which it does from memory alone. `isSynced`: all have all of this one. */
export async function checkStatus(station: Station, fleet: Fleet, stores: Stores, isSynced: boolean): Promise<void> {
    const {name, lab, isArchive, known: {own, metadata}} = station
    const status = await (await fleet.open(station)).status()
    const {pending, sharing: {notArchived, unsent}, scan: {edited, unknown}} = status
    await checkHolding(station, fleet, stores, status)
    const [store, recorded] = [storeIn(stores, station), versions(lab)]
    // What another program left is told of only where a sample belongs, as it is in the way there. `checkMetadata` looks after it.
    const isInTheWay = new Set(status.inTheWay.map(({path: at}) => at))
    const places = [...metadata.keys()].filter(at => isInTheWay.has(at) && samples(lab).some(({path: wanted}) => touches(at, wanted)))
    // A file with audio that is recorded, and that nobody has to look after, may be told of or not.
    const told = [...edited.map(({path: at}) => at), ...unknown].filter(at => !places.includes(at)).filter(at => {
        const hash = hashOf(lab.read(at))
        return !(recorded.has(hash) && (store.get(hash)?.isSound || mayBeGone(station, fleet, stores, hash)))
    })
    expect({name, pending, unrecorded: told.sort()}).toEqual({name, pending: false, unrecorded: [...own.keys()].sort()})
    requireUnsent(station, unsent, isSynced)
    const lists = fleet.stations.filter(each => each.isArchive && each !== station && station.knows.has(each)).map(each => claimed(lab, each.lab.id))
    // An archive goes by its own store, without what it has noted as damaged.
    const known = noted(lab)
    const whole = isArchive ? [...store].filter(([hash, {isSound}]) => isSound || !known.has(hash)).map(([hash]) => hash) : []
    const held = new Set([...lists.flatMap(list => [...list]), ...whole])
    const areAllHeld = [...recorded].every(hash => held.has(hash))
    if (notArchived !== null) {
        expect({name, areAllHeld: notArchived.length === 0}).toEqual({name, areAllHeld})
    }
}

/** What `status` says of changes that no other machine has. After a sync in which all went well there is none. */
function requireUnsent(station: Station, unsent: number, isSynced: boolean): void {
    const {least, most} = unsentOf(station)
    expect({name: station.name, unsent, isRight: unsent >= least && unsent <= (isSynced ? 0 : most)})
        .toEqual({name: station.name, unsent, isRight: true})
}

export async function checkUnsent(station: Station, fleet: Fleet, isSynced: boolean): Promise<number> {
    const {sharing: {unsent}} = await (await fleet.open(station)).status()
    requireUnsent(station, unsent, isSynced)
    return unsent
}
