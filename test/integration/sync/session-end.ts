/** The end of a random session: all can be reached, each syncs until nothing is new, and then all has to be right everywhere. */
import {ContentHash} from "@/manager/types"
import {removeEmptyFolders} from "../manager/session-merge"
import {Station} from "./fleet"
import {checkAgreement, checkBeyondSync, checkCheck, checkFolder, checkNothingLeft, lostAudio, pictureOf} from "./fleet-end"
import {mendStored} from "./fleet-faults"
import {clearTheWay} from "./fleet-metadata"
import {belongingOf, checkSameRules, Stores, storesOf} from "./fleet-part"
import {samples} from "./fleet-reading"
import {SessionTools} from "./session-tools"

/** Far more than it takes: a change goes to an archive and from there to the others, which is two. */
const MOST_ROUNDS = 8
const DAY_MS = 25 * 60 * 60 * 1000

export async function finish({fleet, random, owners, names, note, tell, sync, findDamage}: SessionTools, isShort: boolean): Promise<void> {
    const {stations} = fleet
    const [archive] = stations

    /** Each syncs until, since anything was new or there was trouble, all have done so with nothing new. */
    async function settle(): Promise<Stores> {
        const idle = new Set<Station>()
        let picture = pictureOf(fleet, storesOf(fleet))
        for (let round = 1; round <= MOST_ROUNDS; round++) {
            for (const station of [...stations].sort(() => random.below(3) - 1)) {
                const trouble = await sync(station, [])
                const stores = storesOf(fleet)
                const now = pictureOf(fleet, stores)
                if (trouble > 0 || now !== picture) {
                    idle.clear()
                } else {
                    idle.add(station)
                }
                picture = now
                if (idle.size === stations.length) {
                    tell('rounds', round)
                    return stores
                }
            }
        }
        throw new Error(`After ${MOST_ROUNDS} rounds of syncs there is still something new, or trouble with a machine`)
    }

    async function checkEnd(stores: Stores, isLater: boolean): Promise<void> {
        checkAgreement(fleet, stores)
        const lost = lostAudio(fleet, stores)
        for (const station of stations) {
            checkFolder(station, fleet, lost)
            await checkCheck(fleet, station, stores)
        }
        await checkSameRules(fleet)
        checkNothingLeft(fleet, isLater)
        tell('lost with a machine', lost.size)
    }

    note('all can be reached; check finds the stored audio that is damaged, and each syncs until nothing is new')
    const spoiled = stations.filter(({known: {damaged}}) => damaged.size > 0)
    const countDamaged = (): number => spoiled.reduce((sum, {known: {damaged}}) => sum + damaged.size, 0)
    const before = countDamaged()
    const unseen = new Map<Station, readonly ContentHash[]>()
    for (const station of spoiled) {
        unseen.set(station, await findDamage(station))
    }
    let settled = await settle()
    // Audio comes before the history that names it. If only a deleted sample had it, nothing but another check finds it damaged.
    const late = spoiled.filter(station => unseen.get(station)?.some(hash => station.known.damaged.has(hash)))
    if (late.length > 0) {
        note(`check again, now that the history has come: ${names(late)}`)
        tell('damage found by a second check')
        for (const station of late) {
            await findDamage(station)
        }
        settled = await settle()
    }
    tell('mended by a sync at the end', before - countDamaged())
    if (countDamaged() > 0) {
        note(`what no sync can mend is put back from another disk: ${names(spoiled.filter(({known: {damaged}}) => damaged.size > 0))}`)
        tell('mended by hand', countDamaged())
        for (const station of spoiled) {
            checkBeyondSync(station, fleet, settled)
            mendStored(station, fleet)
        }
        settled = await settle()
    }
    await checkEnd(settled, false)
    tell('unrecorded at the end', stations.reduce((sum, {known: {own}}) => sum + own.size, 0))
    tell('files of other programs at the end', stations.reduce((sum, {known: {metadata}}) => sum + metadata.size, 0))
    tell('samples at the end', samples(archive.lab).length)

    tell('machines with rules at the end', stations.filter(station => belongingOf(fleet, station).rules.length > 0).length)
    if (isShort) {
        return
    }

    // What was not recorded was all there. Without it, the folders are just what the library is.
    note('a day later, the owners take away what they did not record and what is in the way, one makes a change, and each syncs until nothing is new')
    fleet.wait(DAY_MS)
    stations.forEach(clearTheWay)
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
