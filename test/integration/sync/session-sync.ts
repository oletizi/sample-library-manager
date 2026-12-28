/**
 * Random sessions of three to five machines that sync over a real SSH on this computer. Owners change their libraries in every way and leave
 * edits unrecorded; syncs are killed, cut off, and get damaged audio; machines are lost, and the archive is put back to an earlier copy. In
 * the end all can be reached, and each syncs until nothing is new.
 */
import {LibraryDeps} from "@/manager/sample-library"
import {Contents, runner} from "../manager/library-lab"
import {createRandom} from "../manager/random"
import {removeEmptyFolders} from "../manager/session-merge"
import {createFleet, Fleet, Hooks, SHAPES, Station} from "./fleet"
import {createOwners} from "./fleet-changes"
import {
    checkAlways, checkAudioCameFirst, checkReport, checkStatus, deliveries, headsOf, storeIn, Stores, storesOf, watchingOrder,
} from "./fleet-checks"
import {checkAgreement, checkCheck, checkFolder, checkNothingLeft, lostAudio, pictureOf} from "./fleet-end"
import {damageSecretly, damageStored, damagingOnTheWay, mendStored, without} from "./fleet-faults"
import {samples, versions} from "./fleet-reading"
import {MachineLab} from "./machine-lab"
import {CutMode, cutting} from "./sync-sweep"

const FILES: Contents = {
    'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Drums/Kicks/low.wav': 'low', 'Bass/sub.wav': 'sub', 'again.wav': 'kick',
}
/** Far more than it takes: a change goes to an archive and from there to the others, which is two. */
const MOST_ROUNDS = 8
const DAY_MS = 25 * 60 * 60 * 1000

/** How often each thing happened, so that the test can tell whether it tested anything. */
export type Tally = Record<string, number>

export interface SessionPlan {
    readonly seed: number
    /** Three machines and ten steps, instead of up to five and eighteen. */
    readonly isShort: boolean
}

export async function session(machines: MachineLab, {seed, isShort}: SessionPlan, tally: Tally, note: (step: string) => void): Promise<void> {
    const random = createRandom(seed)
    const shape = SHAPES[seed % SHAPES.length]
    const [count, steps] = isShort ? [3, 10] : [3 + random.below(3), 18]
    const fleet = await createFleet(machines, random, `s${seed}-${process.pid}`, count, shape, FILES)
    const {stations} = fleet
    const [archive] = stations
    const owners = createOwners(fleet, random)
    const tell = (what: string, by = 1): void => {
        tally[what] = (tally[what] ?? 0) + by
    }
    note(`${count} machines, ${shape}`)
    tell(shape)
    checkAlways(fleet)

    const others = (station: Station): readonly Station[] => stations.filter(other => other !== station)
    const connecting = (): readonly Station[] => stations.filter(({knows}) => knows.size > 0)
    const known = (from: Station): Station => random.pick([...from.knows])
    const names = (some: Iterable<Station>): string => [...some].map(({name}) => name.replace(/^s\d+-\d+-/, '')).join(', ')

    /** Syncs through the API, and compares all that is said with what is so. Gives how many machines there was trouble with. */
    async function sync(from: Station, to: readonly Station[], deps: Partial<LibraryDeps> = {},
                        meanwhile: () => Promise<void> = async () => undefined): Promise<number> {
        const [before, delivered, heads] = [storesOf(fleet), deliveries(from, fleet), headsOf(fleet)]
        const watching = watchingOrder(from, fleet, deps.runner ?? runner)
        const [report] = await Promise.all([fleet.sync(from, to, {
            ...random.chance(0.3) ? {limits: {transfer: {files: 2, bytes: 2 ** 20, idleS: 120}}} : {}, ...deps, runner: watching.runner,
        }), meanwhile()])
        const stores = checkAlways(fleet)
        checkReport(from, report, fleet, before, stores, heads)
        watching.check(report)
        if (report.machines.every(({audioUnconfirmed}) => audioUnconfirmed === 0)) {
            checkAudioCameFirst(from, fleet, stores, delivered)
        }
        await checkStatus(from, fleet, stores)
        if (report.machines.every(({problem}) => problem === null)) {
            // Nothing is left for a later sync, except what no machine has.
            const store = storeIn(stores, from)
            checkFolder(from, new Set([...versions(from.lab)].filter(hash => !store.get(hash)?.isSound)))
        }
        tally.conflicts = Math.max(tally.conflicts ?? 0, (await (await fleet.open(from)).status()).conflicts.length)
        return report.machines.filter(({problem}) => problem !== null).length
    }

    /** With all that it knows, or with one. */
    const some = (from: Station): readonly Station[] => random.chance(0.6) ? [] : [known(from)]

    /** Waits for what the killed program has started, or goes on beside that as a hasty owner would. */
    async function afterKill(...stopped: readonly Station[]): Promise<string> {
        stopped.forEach(station => station.wasStopped = true)
        const isHasty = random.chance(0.25)
        if (!isHasty) {
            await fleet.quiet()
        }
        return isHasty ? ', going on at once' : ''
    }

    async function cut(mode: CutMode): Promise<string> {
        const from = random.pick(connecting())
        const step = 1 + random.below(10)
        await stir(from)
        const {ssh, made} = cutting(machines, `s${seed}-${process.pid}-${tally.steps}`, step, mode)
        const trouble = await sync(from, some(from), {ssh})
        stations.forEach(station => station.wasStopped = true)
        await fleet.quiet()
        const isCut = made() >= step
        tell(`cut ${mode}`, isCut ? 1 : 0)
        return `${names([from])} syncs, connection ${step} is cut ${mode} it works${isCut ? '' : ', but there are fewer'}; trouble with ${trouble}`
    }

    /** Gives a sync that something goes wrong with something to do, in both directions. */
    async function stir(from: Station): Promise<void> {
        for (const station of [from, ...random.chance(0.6) ? [known(from)] : []]) {
            await owners.change(station)
        }
    }

    const hooks = (most: number): Hooks => ({killAt: 1 + random.below(most), afterwards: random.chance(0.5)})

    const syncs: Record<string, () => Promise<string | null>> = {
        async syncAll() {
            const from = random.pick(connecting())
            await sync(from, [])
            return `${names([from])} syncs with all it knows`
        },
        async syncOne() {
            const from = random.pick(connecting())
            const to = known(from)
            await sync(from, [to])
            return `${names([from])} syncs with ${names([to])}`
        },
        async syncAlone() {
            // One that connects to nobody takes in what was delivered.
            const from = random.pick(stations)
            await sync(from, from.knows.size === 0 ? [] : [known(from)])
            return `${names([from])} syncs by itself`
        },
        async outOfReach() {
            const from = random.pick(connecting())
            const down = others(from).filter(() => random.chance(0.5))
            const away = down.length === 0 ? [known(from)] : down
            const trouble = await sync(from, [], {ssh: without(fleet, away)})
            expect(trouble).toBe([...from.knows].filter(each => away.includes(each)).length)
            tell('out of reach', trouble)
            return `${names([from])} syncs while ${names(away)} cannot be reached`
        },
        async killedHere() {
            const from = random.pick(connecting())
            await stir(from)
            const delivered = deliveries(from, fleet)
            const to = some(from)
            const how = hooks(160)
            const {isKilled, said, code} = await fleet.run(from, ['sync', '--json', ...to.map(({name}) => name)], how)
            const haste = isKilled ? await afterKill(from, ...others(from)) : ''
            if (!isKilled && code !== 0 && code !== 4) {
                throw new Error(`The sync ended with ${code}: ${said}`)
            }
            const stores = checkAlways(fleet)
            if (from.known.damaged.size === 0) {
                checkAudioCameFirst(from, fleet, stores, delivered)
            }
            tell('killed here', isKilled ? 1 : 0)
            return `${names([from])} syncs, killed at step ${how.killAt}${isKilled ? '' : ', which it does not have'}${haste}`
        },
        async killedThere() {
            const from = random.pick(connecting())
            const to = known(from)
            const how = hooks(30)
            await stir(from)
            let trouble = 0
            const isKilled = await fleet.killingThere(to, how, async () => {
                trouble = await sync(from, random.chance(0.5) ? [to] : [])
            })
            const haste = isKilled ? await afterKill(to) : ''
            tell('killed there', isKilled ? 1 : 0)
            return `${names([from])} syncs, and the program on ${names([to])} is killed at step ${how.killAt}`
                + `${isKilled ? '' : ', which it does not have'}; `
                + `trouble with ${trouble}${haste}`
        },
        cutBefore: () => cut('before'),
        cutAfter: () => cut('after'),
        async damagedOnTheWay() {
            const from = random.pick(connecting())
            await stir(from)
            const damaging = damagingOnTheWay(fleet, random)
            const trouble = await sync(from, some(from), {runner: damaging.runner})
            expect({damaged: damaging.count(), isTold: damaging.count() === 0 || trouble > 0}).toEqual({damaged: damaging.count(), isTold: true})
            tell('damaged on the way', damaging.count())
            return `${names([from])} syncs, and ${damaging.count()} files are damaged on the way`
        },
        async damagedInStore() {
            const station = random.pick(stations)
            const hash = damageStored(station, random)
            const from = random.pick(connecting().filter(each => each === station || each.knows.has(station)).concat(connecting()))
            tell('damaged in a store')
            note(`${JSON.stringify(fleet.texts.get(hash ?? ''))} is damaged in the store of ${names([station])}`)
            await sync(from, some(from))
            return `${names([from])} syncs after that`
        },
        async damagedBeforeUse() {
            // What another machine has added needs just the audio that is damaged here.
            const from = random.pick(connecting())
            const to = known(from)
            const {sound, damaged} = from.known
            const hash = await owners.addAgain(to, wanted => sound.has(wanted) && !damaged.has(wanted))
            if (hash === null) {
                return null
            }
            damageSecretly(from, hash)
            tell('damaged before use')
            note(`${names([to])} adds ${JSON.stringify(fleet.texts.get(hash))} again, which is damaged in the store of ${names([from])}`)
            await sync(from, [to])
            return `${names([from])} syncs after that`
        },
        async bothAtOnce() {
            const [one, other] = [random.pick(connecting()), random.pick(connecting())]
            if (one === other) {
                return null
            }
            const [before, heads] = [storesOf(fleet), headsOf(fleet)]
            const reports = await Promise.all([one, other].map(async from => ({from, report: await fleet.sync(from)})))
            const stores = checkAlways(fleet)
            reports.forEach(({from, report}) => checkReport(from, report, fleet, before, stores, heads))
            tell('both at once')
            return `${names([one, other])} sync at the same time`
        },
        async changedMeanwhile() {
            const from = random.pick(connecting())
            const said: string[] = []
            await sync(from, [], {}, async () => {
                for (let left = 3; left > 0; left--) {
                    said.push(await owners.change(from, true))
                }
            })
            tell('changed during a sync')
            return `${names([from])} syncs, and meanwhile: ${said.join(', ')}`
        },
        async wiped() {
            const station = random.pick(random.chance(0.85) ? others(archive) : stations)
            const through = random.pick(others(station))
            await fleet.quiet()
            const isKilled = await fleet.wipe(station, through, random.chance(0.5) ? hooks(120) : {})
            tell('join killed', isKilled ? 1 : 0)
            return `${names([station])} is lost, and joins again through ${names([through])}${isKilled ? ', killed once' : ''}`
        },
        async putBack() {
            await fleet.quiet()
            if (archive.backup === null) {
                fleet.backUp(archive)
                // Soon enough that it still comes to it, and late enough that there is something to lose.
                bag.splice(Math.max(0, bag.length - 2 - random.below(5)), 0, 'putBack')
                return 'the archive is copied'
            }
            fleet.restore(archive)
            tell('archive put back')
            // The owner may do at once what the others would tell him to do, or later.
            if (random.chance(0.4)) {
                await sync(archive, [])
            }
            return 'the archive is put back to an earlier copy'
        },
    }

    const OFTEN = {
        syncAll: 5, syncOne: 2, syncAlone: 2, killedHere: 2, killedThere: 2, damagedOnTheWay: 2, damagedBeforeUse: 2, resolve: 3, editBoth: 3,
    }
    const timesOf: ReadonlyMap<string, number> = new Map(Object.entries(OFTEN))
    const all = [...Object.keys(owners.alone), ...Object.keys(owners.together), ...Object.keys(syncs)]
    const left = all.flatMap(kind => Array.from({length: timesOf.get(kind) ?? 1}, () => kind))
    const bag: string[] = []
    while (left.length > 0) {
        bag.push(...left.splice(random.below(left.length), 1))
    }

    async function doOne(kind: string): Promise<string | null> {
        if (kind in syncs) {
            return syncs[kind]()
        }
        const station = random.pick(stations)
        if (kind in owners.alone) {
            const said = await owners.alone[kind](station)
            return said && `${names([station])}: ${said}`
        }
        const other = random.pick(others(station))
        const said = await owners.together[kind](station, other)
        return said && `${names([station, other])}: ${said}`
    }

    for (let done = 0; done < steps && bag.length > 0;) {
        const [kind] = bag.splice(-1)
        tell('steps')
        // Told before, so that one that fails is known too.
        note(`${kind} ...`)
        const said = await doOne(kind)
        if (said !== null) {
            done++
            note(said)
            tell(kind)
            checkAlways(fleet)
        }
    }

    /** Each syncs until nothing is new. */
    async function settle(): Promise<Stores> {
        for (let round = 1; round <= MOST_ROUNDS; round++) {
            const before = pictureOf(fleet, storesOf(fleet))
            let trouble = 0
            for (const station of [...stations].sort(() => random.below(3) - 1)) {
                trouble += await sync(station, [])
            }
            const stores = storesOf(fleet)
            if (trouble === 0 && pictureOf(fleet, stores) === before) {
                tell('rounds', round)
                return stores
            }
        }
        throw new Error(`After ${MOST_ROUNDS} rounds of syncs there is still something new, or trouble with a machine`)
    }

    async function checkEnd(stores: Stores, isLater: boolean): Promise<void> {
        checkAgreement(fleet, stores)
        const lost = lostAudio(fleet, stores)
        for (const station of stations) {
            checkFolder(station, lost)
            await checkCheck(fleet, station, stores)
        }
        checkNothingLeft(fleet, isLater)
        tell('lost with a machine', lost.size)
    }

    await fleet.quiet()
    note('all can be reached; stored audio that is damaged is found and put back')
    for (const station of stations.filter(({known: {damaged}}) => damaged.size > 0)) {
        const named = versions(station.lab)
        expect((await (await fleet.open(station)).check()).damaged).toEqual([...station.known.damaged].filter(hash => named.has(hash)).sort())
        mendStored(station, fleet)
    }
    note('each syncs until nothing is new')
    await checkEnd(await settle(), false)
    tell('unrecorded at the end', stations.reduce((sum, {known: {own}}) => sum + own.size, 0))
    tell('samples at the end', samples(archive.lab).length)

    // What was not recorded was all there. Without it, the folders are just what the library is.
    note('a day later, the owners take away what they did not record, one makes a change, and each syncs until nothing is new')
    fleet.wait(DAY_MS)
    for (const {lab, known: {own, removed}} of stations) {
        for (const [at, {sample}] of own) {
            lab.remove(at)
            if (sample !== null) {
                removed.add(sample)
            }
        }
        own.clear()
        removeEmptyFolders(lab.folder)
    }
    await owners.add(random.pick(stations), 'End/last.wav')
    const stores = await settle()
    // By now every folder has followed a change, which brings back what was removed by hand.
    stations.forEach(({known: {removed}}) => removed.clear())
    await checkEnd(stores, true)
}
