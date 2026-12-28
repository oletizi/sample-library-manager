/** What must be true of the machines at the end of a random session, when each has synced until nothing was new. */
import fs from "node:fs"
import path from "node:path"
import {ContentHash, LibraryPath} from "@/manager/types"
import {hashes} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {Fleet, Station} from "./fleet"
import {storeIn, Stores} from "./fleet-checks"
import {hiddenVersions} from "./fleet-history"
import {changesIn, filesBelow, headOf, isLocked, MAIN, refs, samples, treeOf, versions, versionsOf} from "./fleet-reading"

/** Contents that the history names and that no machine has any more: only a machine that was lost, or put back, had them. */
export function lostAudio({stations}: Fleet, stores: Stores): ReadonlySet<ContentHash> {
    const all = new Set(stations.flatMap(({lab}) => [...versions(lab)]))
    return new Set([...all].filter(hash => !stations.some(station => storeIn(stores, station).get(hash)?.isSound)))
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

/** Whether one path is the other, or in it, on a disk that takes no notice of letter case. */
function touches(one: LibraryPath, other: LibraryPath): boolean {
    const [a, b] = [one, other].map(name => name.normalize('NFC').toLowerCase())
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * The folder shows the library. A sample may only be absent if its audio is lost, if its owner has removed the file, if something that
 * the owner has not recorded is an edit of it or in its way, or if its file is the last sound copy of what it had. The file of such a
 * sample can stay where it was, and be in the way of others.
 */
export function checkFolder({name, lab, known: {own, removed, damaged}}: Station, lost: ReadonlySet<ContentHash>): void {
    const found = new Map(Object.entries(hashes(lab.snapshot())))
    const shown = samples(lab)
    const edited = new Set([...own.values()].map(({sample}) => sample))
    const lastCopies = new Set([...found.values()].filter(hash => damaged.has(hash)))
    if (lastCopies.size > 0) {
        shown.filter(({id}) => [...versionsOf(lab, id)].some(hash => lastCopies.has(hash))).forEach(({id}) => edited.add(id))
    }
    own.forEach(({content}, at) => {
        expect({name, at, hash: found.get(at)}).toEqual({name, at, hash: hashOf(content)})
        found.delete(at)
    })
    const inTheWay = [...own.keys()]
    let absent = shown.filter(({id, path: at, hash}) => {
        const isThere = found.get(at) === hash
        if (isThere) {
            found.delete(at)
        }
        return !isThere && !lost.has(hash) && !removed.has(id)
    })
    /** What the samples that wait have or had, as the file of an earlier version stays. */
    const excused = new Set(shown.filter(({hash}) => lost.has(hash)).flatMap(({id}) => [...versionsOf(lab, id)]))
    for (const [at] of [...found].filter(([, hash]) => damaged.has(hash))) {
        // Also that of a sample which is deleted by now.
        found.delete(at)
        inTheWay.push(at)
    }
    for (let more = true; more;) {
        const still = absent.filter(sample => !edited.has(sample.id) && !inTheWay.some(at => touches(at, sample.path)))
        absent.filter(sample => !still.includes(sample)).forEach(({id}) => versionsOf(lab, id).forEach(hash => excused.add(hash)))
        more = still.length < absent.length
        absent = still
        for (const [at] of [...found].filter(([, hash]) => excused.has(hash))) {
            found.delete(at)
            inTheWay.push(at)
            more = true
        }
    }
    expect({name, absent, unexplained: [...found.keys()]}).toEqual({name, absent: [], unexplained: []})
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
        headOf(station.lab), ...[...refs(station.lab)].map(each => each.join(' ')), ...[...storeIn(stores, station).keys()].sort(),
        ...Object.entries(hashes(station.lab.snapshot())).map(each => each.join(' ')),
    ].join('\n')).join('\n\n')
}
