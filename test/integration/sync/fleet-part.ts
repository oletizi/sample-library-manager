/**
 * What must be true of machines that hold only some folders: what may leave a store, what a sync may bring, and what the program says of it.
 * What belongs where comes from the model of the test, not from the program.
 */
import {partOf} from "@/manager/holding/part"
import {LibraryStatus} from "@/manager/library-status"
import {ApplyResult} from "@/manager/sample-library"
import {SyncReport} from "@/manager/sync/types"
import {ChangeId, ContentHash, LibraryPath, Plan} from "@/manager/types"
import {hashes} from "../manager/library-lab"
import {Fleet, Station} from "./fleet"
import {claimedByAny, contains, headOf, sampleHistories, samples, Stored, stored, versions} from "./fleet-reading"
import {Belonging, ruleText} from "./fleet-rules"

export type Store = ReadonlyMap<ContentHash, Stored>
export type Stores = ReadonlyMap<Station, Store>

export const storesOf = ({stations}: Pick<Fleet, 'stations'>): Stores => new Map(stations.map(station => [station, stored(station.lab)]))

export function storeIn(stores: Stores, station: Station): Store {
    const store = stores.get(station)
    if (store === undefined) {
        throw new Error(`The store of ${station.name} was not read`)
    }
    return store
}

export const archivesOf = ({stations}: Pick<Fleet, 'stations'>): readonly Station[] => stations.filter(({isArchive}) => isArchive)

/** What belongs on a machine by its own history. */
export const belongingOf = ({rules}: Pick<Fleet, 'rules'>, {lab}: Station, at: ChangeId = headOf(lab)): Belonging =>
    rules.belonging(lab, lab.id, at)

/** What `from` is to send a machine as far as it knows: every version to an archive, otherwise what live samples have that belong there. */
export function neededBy({rules}: Pick<Fleet, 'rules'>, {isArchive, lab: {id}}: Station, {lab}: Station, at: ChangeId): ReadonlySet<ContentHash> {
    const {holds} = rules.belonging(lab, id, at)
    return isArchive ? versions(lab, at) : new Set(samples(lab, at).filter(({path}) => holds(path)).map(({hash}) => hash))
}

/**
 * The same without what that machine itself does not hold, if it has merged all that `from` knows: then it knows better, and can have let
 * go of the audio already. It is no loss, as whatever leaves a store is judged by `checkGone`.
 */
export function stillNeededBy(fleet: Pick<Fleet, 'rules'>, to: Station, from: Station, at: ChangeId): ReadonlySet<ContentHash> {
    const needed = neededBy(fleet, to, from, at)
    const {idle} = contains(to.lab, headOf(to.lab), at) ? belongingOf(fleet, to) : {idle: new Set<ContentHash>()}
    return new Set([...needed].filter(hash => !idle.has(hash)))
}

/** What the unrecorded edits here were made from. The program needs it to tell that they are edits. */
const basesOf = ({known: {own}}: Station): ReadonlySet<ContentHash> => new Set([...own.values()].flatMap(({base}) => base ?? []))

/** Whether audio may be gone from a machine: nothing there needs it, and an archive has it whole at this moment. */
export function mayBeGone(station: Station, fleet: Pick<Fleet, 'rules' | 'stations'>, stores: Stores, hash: ContentHash): boolean {
    return !station.isArchive && belongingOf(fleet, station).idle.has(hash)
        && archivesOf(fleet).some(archive => storeIn(stores, archive).get(hash)?.isSound)
}

/**
 * Whatever is gone from a store since it was last looked at was let go of rightly: the machine is no archive, no sample that belongs there
 * has or had it, no unrecorded edit was made from it, and an archive was asked for it in the last sync and has it whole at this moment.
 */
export function checkGone(station: Station, fleet: Fleet, stores: Stores): void {
    const {name, isArchive, asked, known: {sound, damaged}} = station
    const store = storeIn(stores, station)
    const gone = [...new Set([...sound, ...damaged])].filter(hash => !store.has(hash))
    if (gone.length === 0) {
        return
    }
    const [{needed, idle}, bases] = [belongingOf(fleet, station), basesOf(station)]
    const proofs = archivesOf(fleet).map(archive => storeIn(stores, archive))
    const wrongly = gone.flatMap(hash => {
        const reasons = [
            ...isArchive ? ['this is an archive'] : [], ...needed.has(hash) ? ['a sample that belongs here has or had it'] : [],
            ...needed.has(hash) || idle.has(hash) || versions(station.lab).has(hash) ? [] : ['the history does not know it'],
            ...bases.has(hash) ? ['an unrecorded edit was made from it'] : [],
            ...asked.has(hash) ? [] : ['no archive was asked for it'],
            ...proofs.some(proof => proof.get(hash)?.isSound) ? [] : ['no archive has it whole'],
        ]
        return reasons.length === 0 ? [] : [`${fleet.texts.get(hash)}: ${reasons.join(', ')}`]
    })
    expect({name, lost: wrongly}).toEqual({name, lost: []})
    fleet.count('audio let go of', gone.length)
    fleet.count('let go of though damaged here', gone.filter(hash => damaged.has(hash)).length)
    gone.forEach(hash => [sound, damaged].forEach(set => set.delete(hash)))
}

/**
 * Stored audio that nothing here needs. `least` leaves out what a file in the folder still has, or an edit there was made from, as that
 * stays with the file. `most` has also what nobody can say for certain.
 */
export function idleIn(station: Station, fleet: Fleet, stores: Stores): {readonly least: readonly ContentHash[]; readonly most: readonly ContentHash[]} {
    const [store, {needed, idle}] = [storeIn(stores, station), belongingOf(fleet, station)]
    const inFolder = new Set([...basesOf(station), ...Object.values(hashes(station.lab.snapshot()))])
    return {
        least: [...store.keys()].filter(hash => idle.has(hash) && !inFolder.has(hash)),
        most: [...store.keys()].filter(hash => !needed.has(hash) && versions(station.lab).has(hash)),
    }
}

/** At the end nothing is left that could go, on a machine that can reach the archive itself. */
export function checkNothingIdle(station: Station, fleet: Fleet, stores: Stores): void {
    const {name, knows} = station
    if ([...knows].some(({isArchive}) => isArchive)) {
        expect({name, couldGo: idleIn(station, fleet, stores).least}).toEqual({name, couldGo: []})
    }
}

function checkAmount(name: string, what: string, files: number, {least, most}: ReturnType<typeof idleIn>): void {
    const isRight = files >= least.length && files <= most.length
    expect({name, what, files, least: least.length, most: most.length, isRight})
        .toEqual({name, what, files, least: least.length, most: most.length, isRight: true})
}

/** Whether it is told that choices of folders stand side by side if, and only if, they do, and what is held by them. */
export function checkUnsettled(station: Station, fleet: Fleet, told: SyncReport['unsettledRules'], at: ChangeId): void {
    const {name, isArchive} = station
    const {rules, isUnsettled} = belongingOf(fleet, station, at)
    const isSo = isUnsettled && !isArchive
    expect({name, unsettled: told && ruleText(told)}).toEqual({name, unsettled: isSo ? ruleText(rules) : null})
    fleet.count('choices told as side by side', isSo ? 1 : 0)
}

/** What the program says of the part that is held here. */
export async function checkHolding(station: Station, fleet: Fleet, stores: Stores,
                                   {notHeld, unsettledRules, sharing: {stillLeaving}}: Pick<LibraryStatus, 'notHeld' | 'unsettledRules' | 'sharing'>): Promise<void> {
    const {name, lab} = station
    const {rules, holds} = belongingOf(fleet, station)
    const library = await fleet.open(station)
    expect({name, rules: ruleText(await library.holding())}).toEqual({name, rules: ruleText(rules)})
    const away = samples(lab).filter(({path}) => !holds(path)).map(({path}) => path).sort()
    expect({name, away: (await library.list()).filter(({held}) => !held).map(({path}) => path)}).toEqual({name, away})
    expect({name, notHeld: notHeld.samples}).toEqual({name, notHeld: away.length})
    checkUnsettled(station, fleet, unsettledRules, headOf(lab))
    checkAmount(name, 'waiting to go, as status tells', stillLeaving.files, idleIn(station, fleet, stores))
}

/** How things were before a sync. */
interface Before {
    readonly stores: Stores
    /** What each machine had, with what lay there on its way into the store. */
    readonly audio: ReadonlyMap<Station, ReadonlySet<ContentHash>>
    /** Whether nothing else happened on any machine during the sync. */
    readonly isSteady: boolean
}

/** What a sync says of letting go, and that it has let go of all that it could. `reached` are the machines that it has reached. */
export function checkLetGo(from: Station, {released, stillLeaving, notConfirmed, notRemoved, machines}: SyncReport, fleet: Fleet,
                           {stores: before, audio, isSteady}: Before, stores: Stores,
                           reached: readonly Station[]): void {
    const {name} = from
    const [earlier, ours] = [storeIn(before, from), storeIn(stores, from)]
    const gone = [...earlier.keys()].filter(hash => !ours.has(hash))
    const archives = reached.filter(({isArchive}) => isArchive)
    const fetched = machines.reduce((sum, {audioFetched}) => sum + audioFetched, 0)
    // What came during the sync can have gone in it as well, and so can what a stopped one had left on its way, which this one took in first.
    const takenIn = [...audio.get(from) ?? []].filter(hash => !earlier.has(hash) && !ours.has(hash))
    const most = isSteady ? gone.length + fetched + takenIn.length : Infinity
    expect({name, released: released.files, isRight: released.files >= gone.length && released.files <= most, notRemoved})
        .toEqual({name, released: released.files, isRight: true, notRemoved: []})
    if (archives.length === 0) {
        expect({name, released: released.files, notConfirmed}).toEqual({name, released: 0, notConfirmed: []})
    }
    if (!isSteady) {
        return
    }
    const idle = idleIn(from, fleet, stores)
    checkAmount(name, 'waiting to go, as the sync tells', stillLeaving.files, idle)
    const done = archives.filter(({name: address}) => machines.some(each => each.address === address && each.problem === null))
    const isProved = (hash: ContentHash): boolean =>
        done.some(archive => [before, stores].every(at => storeIn(at, archive).get(hash)?.isSound))
    expect({name, couldHaveGone: idle.least.filter(hash => earlier.has(hash) && isProved(hash))}).toEqual({name, couldHaveGone: []})
    // A sample is named whose audio has to stay for want of a sound copy on any archive that was asked.
    const without = idle.least.filter(hash => earlier.has(hash) && done.length > 0
        && archives.every(archive => [before, stores].every(at => !storeIn(at, archive).get(hash)?.isSound)))
    const named = new Set([...sampleHistories(from.lab, headOf(from.lab)).values()]
        .filter(({now, paths}) => (now === null ? [...paths] : [now]).some(at => notConfirmed.includes(at))).flatMap(({contents}) => [...contents]))
    fleet.count('named as not confirmed', without.length)
    expect({name, notNamed: without.filter(hash => !named.has(hash))}).toEqual({name, notNamed: []})
    // An archive can also lack what is damaged here.
    if (idle.most.every(isProved)) {
        expect({name, notConfirmed}).toEqual({name, notConfirmed: []})
    }
    checkNotFetched(from, belongingOf(fleet, from).idle, audio.get(from), ours)
    for (const to of reached.filter(({isArchive}) => !isArchive)) {
        const there = fleet.rules.belonging(from.lab, to.lab.id, headOf(from.lab))
        checkNotFetched(to, there.idle, audio.get(to), storeIn(stores, to))
    }
}

/**
 * What does not belong on a machine is not brought there. What a stopped sync has brought when it still did gets into the store all the same,
 * by the next sync, and goes with that or the one after. `checkNothingIdle` sees to that.
 */
function checkNotFetched({name}: Station, idle: ReadonlySet<ContentHash>, before: ReadonlySet<ContentHash> | undefined, now: Store): void {
    if (before === undefined) {
        throw new Error(`What ${name} had before the sync was not read`)
    }
    const brought = [...now.keys()].filter(hash => !before.has(hash) && idle.has(hash))
    expect({name, broughtThoughNotHeld: brought}).toEqual({name, broughtThoughNotHeld: []})
}

/** What a change says of audio that is not here. Gives the contents that its folder lacks for that reason. */
export function checkToFetch({name, lab}: Station, fleet: Fleet, plan: Pick<Plan, 'toFetch'>, {toFetch, missing}: ApplyResult): ReadonlySet<ContentHash> {
    const hashAt = new Map(samples(lab).map(({path, hash}) => [path, hash]))
    const {holds} = fleet.rules.belonging(lab, lab.id, headOf(lab))
    const [store, word] = [stored(lab), claimedByAny(lab)]
    const told = [...toFetch, ...missing].map((at: LibraryPath) => ({at, hash: hashAt.get(at) ?? ''}))
    expect({name, elsewhere: told.filter(({at, hash}) => hash === '' || !holds(at))}).toEqual({name, elsewhere: []})
    expect({name, planned: plan.toFetch}).toEqual({name, planned: toFetch})
    const awaited = told.slice(0, toFetch.length)
    expect({name, neverConfirmed: awaited.filter(({hash}) => !word.has(hash)), here: awaited.filter(({hash}) => store.has(hash))})
        .toEqual({name, neverConfirmed: [], here: []})
    fleet.count('told as to be fetched', toFetch.length)
    return new Set(told.map(({hash}) => hash))
}

/** Every machine tells the same of the folders of each, also of those that are no more, and it is what the owners have typed. */
export async function checkSameRules(fleet: Fleet): Promise<void> {
    const {stations, gone, rules} = fleet
    for (const {name, lab} of stations) {
        const [journal, head] = [await lab.journal(), headOf(lab)]
        const records = await journal.records(head)
        for (const machine of [...stations.map(station => station.lab.id), ...gone]) {
            const {rules: said, isUnsettled} = await partOf(journal, machine, head, records)
            const model = rules.belonging(stations[0].lab, machine, headOf(stations[0].lab))
            expect({name, machine, said: ruleText(said), isUnsettled})
                .toEqual({name, machine, said: ruleText(model.rules), isUnsettled: model.isUnsettled})
        }
    }
}
