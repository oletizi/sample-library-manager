/**
 * Random sessions of three to five machines that sync over a real SSH on this computer. Owners change their libraries in every way and leave
 * edits unrecorded; syncs are killed, cut off, and get damaged audio; machines are lost, and the archive is put back to an earlier copy. In
 * the end all can be reached, and each syncs until nothing is new.
 */
import {LibraryDeps} from "@/manager/sample-library"
import {ContentHash} from "@/manager/types"
import {Contents, runner} from "../manager/library-lab"
import {createRandom} from "../manager/random"
import {createFleet, Hooks, SHAPES, Station} from "./fleet"
import {createOwners} from "./fleet-changes"
import {checkAlways, checkAudioCameFirst, checkReport, checkStatus, checkUnsent, deliveries, earlierOf, watchingOrder} from "./fleet-checks"
import {checkFolder} from "./fleet-end"
import {damageLeft, damageSecretly, damageStored, damagingOnTheWay, without} from "./fleet-faults"
import {createHolders} from "./fleet-holding"
import {createLittering} from "./fleet-metadata"
import {belongingOf, storeIn, storesOf} from "./fleet-part"
import {headOf, samples, versions} from "./fleet-reading"
import {MachineLab} from "./machine-lab"
import {finish} from "./session-end"
import {holdingSyncs} from "./session-holding"
import {Around, SessionTools, Tally} from "./session-tools"
import {CutMode, cutting} from "./sync-sweep"

const FILES: Contents = {
    'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Drums/Kicks/low.wav': 'low', 'Drums/Kicks/high.wav': 'high', 'Bass/sub.wav': 'sub',
    'Bass/deep.wav': 'deep', 'again.wav': 'kick',
}
/** Makes other numbers than those of any seed of a session. */
const ASIDE = 1_000_000

export interface SessionPlan {
    readonly seed: number
    /**
     * The kinds of the steps of a short session, in any order. It has three machines, instead of up to five and eighteen steps of any kind,
     * and ends when all is the same everywhere. Null for a long one.
     */
    readonly only: readonly string[] | null
}

export async function session(machines: MachineLab, {seed, only}: SessionPlan, tally: Tally, note: (step: string) => void): Promise<void> {
    const random = createRandom(seed)
    const shape = SHAPES[seed % SHAPES.length]
    const [count, steps] = only ? [3, only.length] : [3 + random.below(3), 18]
    const fleet = await createFleet(machines, random, `s${seed}-${process.pid}`, count, shape, FILES)
    const {stations} = fleet
    const [archive] = stations
    const owners = createOwners(fleet, random)
    const holders = createHolders(fleet, random, owners)
    const aside = createRandom(seed + ASIDE)
    const litter = createLittering(aside)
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
                        {meanwhile, isDisturbed = Object.keys(deps).length > 0, isChanged = meanwhile !== undefined, spoiled}: Around = {}): Promise<number> {
        const earlier = earlierOf(from, fleet, isDisturbed || isRestless, !isChanged && !isRestless)
        const delivered = deliveries(from, fleet)
        const watching = watchingOrder(from, fleet, deps.runner ?? runner)
        const [report] = await Promise.all([fleet.sync(from, to, {
            ...random.chance(0.3) ? {limits: {transfer: {files: 2, bytes: 2 ** 20, idleS: 120}}} : {}, ...deps, runner: watching.runner,
        }), meanwhile?.()])
        const stores = checkAlways(fleet)
        checkReport(from, report, fleet, earlier, stores, spoiled?.())
        watching.check(report)
        if (report.machines.every(({audioUnconfirmed}) => audioUnconfirmed === 0)) {
            checkAudioCameFirst(from, fleet, stores, delivered)
        }
        const isComplete = report.machines.every(({problem}) => problem === null)
        await checkStatus(from, fleet, stores, isComplete && report.machines.length > 0 && !isChanged)
        if (isComplete) {
            // Nothing is left for a later sync, except what no machine has that was reached, all of which was told. If something was changed
            // meanwhile, that can need audio which only the next sync brings; whether any has gone wrongly is what `checkGone` tells.
            const told = samples(from.lab, report.head).filter(({path}) => report.missing.includes(path))
            const since = isChanged ? samples(from.lab).filter(({hash}) => !storeIn(stores, from).has(hash)) : []
            checkFolder(from, fleet, new Set([...told, ...since].map(({hash}) => hash)))
        }
        tally.conflicts = Math.max(tally.conflicts ?? 0, (await (await fleet.open(from)).status()).conflicts.length)
        return report.machines.filter(({problem}) => problem !== null).length
    }

    /** The machines on which a sync can leave something. */
    const involved = (from: Station, to: readonly Station[]): readonly Station[] => [from, ...to.length > 0 ? to : from.knows]

    /** With all that it knows, or with one. */
    const some = (from: Station): readonly Station[] => random.chance(0.6) ? [] : [known(from)]

    /** Whether what a killed program has started may still run. */
    let isRestless = false
    async function quiet(): Promise<void> {
        await fleet.quiet()
        isRestless = false
    }

    /** Waits for what the killed program has started, or goes on beside that as a hasty owner would. */
    async function afterKill(...stopped: readonly Station[]): Promise<string> {
        stopped.forEach(station => station.wasStopped = true)
        const isHasty = random.chance(0.25)
        isRestless = true
        if (!isHasty) {
            await quiet()
        }
        return isHasty ? ', going on at once' : ''
    }

    async function cut(mode: CutMode): Promise<string> {
        const from = random.pick(connecting())
        const step = 1 + random.below(10)
        await stir(from)
        const {ssh, made} = cutting(machines, `s${seed}-${process.pid}-${tally.steps}`, step, mode)
        const to = some(from)
        const trouble = await sync(from, to, {ssh})
        involved(from, to).forEach(station => station.wasStopped = true)
        await quiet()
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

    /** The owner runs `check`, which finds just what is damaged of what the history names. Returns what it could not find. */
    async function findDamage(station: Station): Promise<readonly ContentHash[]> {
        const [named, damaged] = [versions(station.lab), [...station.known.damaged].sort()]
        expect((await (await fleet.open(station)).check()).damaged).toEqual(damaged.filter(hash => named.has(hash)))
        return damaged.filter(hash => !named.has(hash))
    }

    const hooks = (most: number): Hooks => ({killAt: 1 + random.below(most), afterwards: random.chance(0.5)})

    const tools: SessionTools = {fleet, random, owners, holders, names, note, tell, sync, afterKill, findDamage}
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
            const haste = isKilled ? await afterKill(...involved(from, to)) : ''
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
                trouble = await sync(from, random.chance(0.5) ? [to] : [], {}, {isDisturbed: true})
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
            const trouble = await sync(from, some(from), {runner: damaging.runner}, {spoiled: () => damaging.spoiledOn(from)})
            const {brought, leftOver} = damaging
            expect({brought, isTold: brought.length === 0 || trouble > 0}).toEqual({brought, isTold: true})
            tell('damaged on the way', brought.length)
            return `${names([from])} syncs, and ${brought.length + leftOver.length} files are damaged on the way`
        },
        /** The other machine is stopped as it takes in what has arrived, and that is damaged where it lies by the time of the next sync. */
        async damagedWhereLeft() {
            const from = random.pick(connecting())
            const to = known(from)
            await owners.change(from)
            // Two steps make the folder, and with the third it begins to take in what is there then.
            const how: Hooks = {killAt: 3 + random.below(2), within: '/incoming/'}
            const isKilled = await fleet.killingThere(to, how, async () => {
                await sync(from, [to], {}, {isDisturbed: true})
            })
            if (isKilled) {
                to.wasStopped = true
                await quiet()
            }
            const left = damageLeft(to, random)
            await stir(from)
            await sync(from, [to], {}, {isDisturbed: true})
            tell('damaged where an earlier sync left it', left)
            return `${names([from])} syncs, and ${names([to])} is ${isKilled ? 'killed' : 'not killed'} as it takes in what came; ${
                left} of the files left there are damaged, and ${names([from])} syncs again`
        },
        async damagedInStore() {
            const station = random.pick(stations)
            const hash = damageStored(station, random)
            if (hash === null) {
                return null
            }
            const from = random.pick(connecting().filter(each => each === station || each.knows.has(station)).concat(connecting()))
            tell('damaged in a store')
            note(`${JSON.stringify(fleet.texts.get(hash))} is damaged in the store of ${names([station])}`)
            const isChecked = random.chance(0.5)
            if (isChecked) {
                await findDamage(station)
            }
            await sync(from, some(from))
            return `${isChecked ? `${names([station])} runs check, and ` : ''}${names([from])} syncs after that`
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
            const earlier = new Map([one, other].map(from => [from, earlierOf(from, fleet, true, false)]))
            const reports = await Promise.all([one, other].map(async from => ({from, report: await fleet.sync(from)})))
            const stores = checkAlways(fleet)
            reports.forEach(({from, report}) => checkReport(from, report, fleet, earlier.get(from) ?? earlierOf(from, fleet, true, false), stores))
            tell('both at once')
            return `${names([one, other])} sync at the same time`
        },
        async changedMeanwhile() {
            const from = random.pick(connecting())
            const said: string[] = []
            await sync(from, [], {}, {meanwhile: async () => {
                for (let left = 3; left > 0; left--) {
                    said.push(await owners.change(from, true))
                }
            }})
            tell('changed during a sync')
            return `${names([from])} syncs, and meanwhile: ${said.join(', ')}`
        },
        async wiped() {
            const station = random.pick(random.chance(0.85) ? others(archive) : stations)
            const through = random.pick(others(station))
            await quiet()
            const folders = station === archive || random.chance(0.4) ? [] : holders.someFolders(through)
            const isKilled = await fleet.wipe(station, through, random.chance(0.5) ? hooks(120) : {}, folders)
            tell('join killed', isKilled ? 1 : 0)
            tell('joined with some folders', folders.length > 0 ? 1 : 0)
            // Nothing else is ever brought.
            const [store, {idle}] = [storeIn(storesOf(fleet), station), belongingOf(fleet, station)]
            expect({folders, broughtThoughNotHeld: [...store.keys()].filter(hash => idle.has(hash))}).toEqual({folders, broughtThoughNotHeld: []})
            return `${names([station])} is lost, and joins again through ${names([through])}${folders.length > 0 ? ` with only ${folders.join(', ')}` : ''}`
                + `${isKilled ? ', killed once' : ''}`
        },
        async putBack() {
            await quiet()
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
        async putBackOther() {
            await quiet()
            const copied = others(archive).find(({backup}) => backup !== null)
            if (copied === undefined) {
                const station = random.pick(others(archive))
                fleet.backUp(station)
                bag.splice(Math.max(0, bag.length - 2 - random.below(5)), 0, 'putBackOther')
                return `${names([station])} is copied`
            }
            /** Chooses folders, if there are any to choose. */
            const chooses = async (): Promise<string | null> => {
                const typed = holders.choose(copied, random.pick(['release', 'release', 'hold']), random.chance(0.4))
                return typed && holders.type(copied, typed)
            }
            // Often its owner has chosen folders since, and does so again before the machine hears of that.
            const isForgetful = random.chance(0.75)
            const earlier = isForgetful ? await chooses() : null
            if (earlier !== null) {
                checkAlways(fleet)
                note(`${names([copied])}: ${earlier}`)
                await (copied.knows.size > 0 ? sync(copied, []) : sync(archive, [copied]))
            }
            const choicesOf = ({lab}: Station) => fleet.rules.choices(lab, lab.id, headOf(lab)).length
            const before = choicesOf(copied)
            fleet.restore(copied)
            copied.backup = null
            tell('machine put back')
            const isLost = choicesOf(copied) < before
            tell('machine put back without a choice that it had made', isLost ? 1 : 0)
            const again = isForgetful ? await chooses() : null
            tell('chosen again after such a loss', isLost && choicesOf(copied) > 0 && again !== null && !again.includes('refused') ? 1 : 0)
            return `${names([copied])} is put back to an earlier copy, with the folders that it held then${again === null ? '' : `; then ${again}`}`
        },
        ...holdingSyncs(tools),
    }

    const OFTEN = {
        syncAll: 5, syncOne: 2, killedHere: 2, killedThere: 2, damagedOnTheWay: 2, damagedBeforeUse: 2, resolve: 3, editBoth: 3,
        hold: 3, holdOnly: 2, release: 3, undoAway: 3, touchWaiting: 2, changeAway: 2, holdingAndMove: 2, whileReading: 3, killedHolding: 3,
        killedLettingGo: 3, damagedReleased: 2, outAndIn: 2, editAndBack: 3,
    }
    const timesOf: ReadonlyMap<string, number> = new Map(Object.entries(OFTEN))
    const kinds = {alone: {...owners.alone, ...holders.alone}, together: {...owners.together, ...holders.together}}
    const all = [...Object.keys(kinds.alone), ...Object.keys(kinds.together), ...Object.keys(syncs)]
    const left = all.flatMap(kind => Array.from({length: timesOf.get(kind) ?? 1}, () => kind))
    const bag: string[] = []
    // The last ones come first.
    for (const kindsLeft of [left, ...only ? [[...only]] : []]) {
        while (kindsLeft.length > 0) {
            bag.push(...kindsLeft.splice(random.below(kindsLeft.length), 1))
        }
    }

    // A long one comes to it often, without other steps for the seeds that the suite has.
    if (only === null && aside.chance(0.7)) {
        bag.splice(bag.length - 1 - aside.below(steps - 5), 0, 'putBackOther')
    }

    async function tellUnsent(station: Station): Promise<void> {
        tell('told as unsent', await checkUnsent(station, fleet, false) > 0 ? 1 : 0)
    }

    /** Now and then other programs leave something beside a sample. It is no step, so that the rest of a seed goes on as without it. */
    function leaveMetadata(): void {
        const station = aside.pick(stations)
        const name = aside.chance(0.6) ? litter(station) : null
        if (name !== null) {
            tell('files of other programs')
            note(`another program leaves ${name} on ${names([station])}`)
        }
    }

    async function doOne(kind: string): Promise<string | null> {
        if (kind in syncs) {
            return syncs[kind]()
        }
        const station = random.pick(kind in holders.alone ? others(archive) : stations)
        if (kind in kinds.alone) {
            const said = await kinds.alone[kind](station)
            await tellUnsent(station)
            return said && `${names([station])}: ${said}`
        }
        const other = random.pick(others(station))
        const said = await kinds.together[kind](station, other)
        await tellUnsent(station)
        await tellUnsent(other)
        return said && `${names([station, other])}: ${said}`
    }

    for (const station of others(archive).filter(() => random.chance(0.5))) {
        note(`at the beginning, ${names([station])}: ${await holders.alone[random.pick(['release', 'holdOnly'])](station)}`)
        checkAlways(fleet)
    }
    for (let done = 0; done < steps && bag.length > 0;) {
        const [kind] = bag.splice(-1)
        tell('steps')
        leaveMetadata()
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

    await quiet()
    await finish(tools, only !== null)
    fleet.counts.forEach((times, what) => tell(what, times))
}
