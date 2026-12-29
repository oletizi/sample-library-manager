/** What must be true of the machines at the end of a random session, when each has synced until nothing was new. */
import fs from "node:fs"
import path from "node:path"
import {ContentHash} from "@/manager/types"
import {hashes} from "../manager/library-lab"
import {Fleet, Station} from "./fleet"
import {judgeFolder} from "./fleet-excuses"
import {storeIn, Stores} from "./fleet-checks"
import {hiddenVersions} from "./fleet-history"
import {changesIn, filesBelow, headOf, isLocked, MAIN, refs, samples, treeOf, versions} from "./fleet-reading"

/** Contents that the history names and that no machine has any more. Only a machine that was lost, or put back, may have had them. */
export function lostAudio({stations, lostWith}: Fleet, stores: Stores): ReadonlySet<ContentHash> {
    const all = new Set(stations.flatMap(({lab}) => [...versions(lab)]))
    const lost = [...all].filter(hash => !stations.some(station => storeIn(stores, station).get(hash)?.isSound))
    expect({lostWithoutReason: lost.filter(hash => !lostWith.has(hash))}).toEqual({lostWithoutReason: []})
    return new Set(lost)
}

/**
 * All have the same changes, records and conflicts, nothing that anybody made and nobody replaced is out of sight, and the archive has
 * every version that any of them has.
 */
export function checkAgreement(fleet: Fleet, stores: Stores): void {
    const {stations} = fleet
    const [first, ...others] = stations.map(({name, lab}) => ({name, tree: treeOf(lab), samples: samples(lab), changes: changesIn(lab)}))
    for (const other of others) {
        expect({name: other.name, samples: other.samples}).toEqual({name: other.name, samples: first.samples})
        expect({name: other.name, tree: other.tree}).toEqual({name: other.name, tree: first.tree})
        expect({name: other.name, changes: other.changes}).toEqual({name: other.name, changes: first.changes})
    }
    expect(hiddenVersions(stations[0].lab)).toEqual([])
    const lost = lostAudio(fleet, stores)
    for (const archive of stations.filter(({isArchive}) => isArchive)) {
        const store = storeIn(stores, archive)
        expect([...versions(archive.lab)].filter(hash => !lost.has(hash) && !store.get(hash)?.isSound)).toEqual([])
    }
}

/** The folder shows the library, apart from what `judgeFolder` has a reason for. */
export function checkFolder(station: Station, lost: ReadonlySet<ContentHash>): void {
    const {name} = station
    const {absent, unexplained, altered} = judgeFolder(station, lost)
    expect({name, absent, unexplained, altered}).toEqual({name, absent: [], unexplained: [], altered: []})
}

/** `check` finds nothing wrong, but tells just what is lost and what this machine does not hold of the past. */
export async function checkCheck(fleet: Fleet, station: Station, stores: Stores): Promise<void> {
    const {name, lab, known: {own}} = station
    const store = storeIn(stores, station)
    const live = new Set(samples(lab).map(({hash}) => hash))
    const lacking = [...versions(lab)].filter(hash => !store.get(hash)?.isSound).sort()
    const [missing, oldVersions] = [lacking.filter(hash => live.has(hash)), lacking.filter(hash => !live.has(hash))]
    const report = await (await fleet.open(station)).check()
    // A machine that knows no other is to have every version itself, as the owner of the program has decided.
    const needsEveryVersion = station.isArchive || station.knows.size === 0
    expect({name, ...report}).toMatchObject({
        name, ok: missing.length === 0 && (oldVersions.length === 0 || !needsEveryVersion), needsEveryVersion,
        machines: [], missing, oldVersions, damaged: [], journal: [], mismatched: [], unreadable: [],
        edited: [...own].filter(([, {sample}]) => sample !== null).map(([at]) => at).sort(),
    })
}

/**
 * What is still damaged when each has synced could come from no other machine: none that this one connects to has it whole. Nor has one
 * that connects to it and would send it, which is every version for an archive, and otherwise what live samples have.
 */
export function checkBeyondSync(station: Station, {stations}: Fleet, stores: Stores): void {
    const {name, lab, isArchive, knows, known: {damaged}} = station
    const [named, live] = [versions(lab), new Set(samples(lab).map(({hash}) => hash))]
    const couldCome = [...damaged].filter(hash => named.has(hash) && stations.some(other => storeIn(stores, other).get(hash)?.isSound
        && (knows.has(other) || (other.knows.has(station) && (isArchive || live.has(hash))))))
    expect({name, couldCome}).toEqual({name, couldCome: []})
}

/** Nothing is left of what only passes through. `isLater`: a day has passed, after which what was stopped halfway is swept too. */
export function checkNothingLeft({stations, gone}: Fleet, isLater: boolean): void {
    for (const {name, lab, wasStopped} of stations) {
        const isGone = (file: string): boolean => [...gone].some(id => file.startsWith(`delivered/${id}`) || file.startsWith(`fetched/${id}`))
        const passing = [...refs(lab).keys()].filter(ref => ref !== MAIN && !/^refs\/machines\/[0-9a-f-]{36}$/.test(ref))
        const left = {
            name, refs: isLater || !wasStopped ? passing : [], incoming: filesBelow(lab, 'incoming').filter(file => !isGone(file)),
            staging: isLater || !wasStopped ? filesBelow(lab, 'staging') : [],
            // What the folder was last brought up to date with stays noted there; files do not.
            // So do copies that turned out not to be needed, or that wait for something of the owner's, until the next change.
            aside: filesBelow(lab, 'aside').filter(file => !/^[^/]+\/(manifest\.json|notes)$/.test(file)
                && (isLater || !/^[^/]+\/new\/\d+$/.test(file))),
            locked: ['lock', 'sync.lock'].filter(file => isLocked(path.join(lab.data, file))),
            notes: ['recorded-files', 'joining.json'].filter(file => fs.existsSync(path.join(lab.data, file))),
            // Nobody removes the small file that a kill leaves while a list is written anew. It does no harm.
            unfinished: [...fs.readdirSync(lab.root), ...fs.readdirSync(lab.data)].filter(file =>
                file.includes('.new-') ? !wasStopped : /\.partial|\.joining|\.damaged-|\.making/.test(file)),
        }
        expect(left).toEqual({name, refs: [], incoming: [], staging: [], aside: [], locked: [], notes: [], unfinished: []})
    }
}

/** Changes whenever a sync has done anything on any machine. */
export function pictureOf({stations}: Fleet, stores: Stores): string {
    return stations.map(station => [
        headOf(station.lab), ...[...refs(station.lab)].map(each => each.join(' ')),
        ...[...storeIn(stores, station)].map(([hash, {isSound}]) => `${hash} ${isSound}`).sort(),
        ...Object.entries(hashes(station.lab.snapshot())).map(each => each.join(' ')),
    ].join('\n')).join('\n\n')
}
