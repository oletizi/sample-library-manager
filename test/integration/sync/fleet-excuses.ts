/**
 * What may be wrong with the machines of a random session, and why. Each excuse names what has happened: audio that only a lost machine
 * had, a stored copy that the test has damaged, a file that its owner left unrecorded or took away. Without that, it is a failure.
 */
import fs from "node:fs"
import path from "node:path"
import {ContentHash, LibraryPath, SampleId} from "@/manager/types"
import {hashes} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {Fleet, OwnFile, Station} from "./fleet"
import {contains, filesBelow, git, headOf, lines, MAIN, refs, samples, ShownSample, Stored, stored, versionsOf} from "./fleet-reading"

/** What a machine has in its store, sound or damaged by the test, and what lies there on its way into it. */
export function audioOf({lab, known: {damaged}}: Station, store: ReadonlyMap<ContentHash, Stored> = stored(lab)): ReadonlySet<ContentHash> {
    const onTheWay = filesBelow(lab, 'incoming').flatMap(name => {
        try {
            return hashOf(fs.readFileSync(path.join(lab.data, 'incoming', name), 'utf8'))
        } catch (e) {
            if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
                // Something that was not waited for has just taken it in.
                return []
            }
            throw e
        }
    })
    return new Set([...[...store].filter(([hash, {isSound}]) => isSound || damaged.has(hash)).map(([hash]) => hash), ...onTheWay])
}

/** Notes what is lost for good as this machine loses all but `left`: what no other machine has, nor anything on its way to one. */
export function noteLoss(station: Station, left: ReadonlySet<ContentHash>, {stations, lostWith}: Pick<Fleet, 'stations' | 'lostWith'>): void {
    const elsewhere = new Set(stations.filter(other => other !== station).flatMap(other => [...audioOf(other)]))
    for (const hash of audioOf(station)) {
        if (!left.has(hash) && !elsewhere.has(hash)) {
            lostWith.add(hash)
        }
    }
}

/** Whether one path is the other, or in it, on a disk that takes no notice of letter case. */
export function touches(one: LibraryPath, other: LibraryPath): boolean {
    const [a, b] = [one, other].map(name => name.normalize('NFC').toLowerCase())
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

export interface Judged {
    /** Samples that are not in the folder, and files that are, without a reason. */
    readonly absent: readonly ShownSample[]
    readonly unexplained: readonly LibraryPath[]
    /** Files of the owner that are not as he left them. */
    readonly altered: readonly LibraryPath[]
    /** Whether there is a reason for the program to leave something as it was at a path. */
    mayKeep(name: LibraryPath): boolean
}

/**
 * Compares the folder with what of the library belongs there. A sample may only be absent if its audio is `lost`, if its owner has removed the file, if something
 * that the owner has not recorded is an edit of it or in its way, as what other programs left can be, or if its file is the last sound
 * copy of what it had, as the stored one is damaged or not there. The file of such a sample can stay where it was, and be in the way of others.
 */
export function judgeFolder({lab, known: {own, removed, damaged, metadata}}: Station, {rules}: Pick<Fleet, 'rules'>, lost: ReadonlySet<ContentHash>,
                            before: ReadonlyMap<LibraryPath, OwnFile> = own): Judged {
    const found = new Map(Object.entries(hashes(lab.snapshot())))
    const {holds} = rules.belonging(lab, lab.id, headOf(lab))
    const shown = samples(lab).filter(({path: at}) => holds(at))
    const edited = new Set<SampleId | null>([...own.values(), ...before.values()].map(({sample}) => sample))
    const lastCopies = new Set([...found.values()].filter(hash => damaged.has(hash)))
    if (lastCopies.size > 0) {
        shown.filter(({id}) => [...versionsOf(lab, id)].some(hash => lastCopies.has(hash))).forEach(({id}) => edited.add(id))
    }
    const altered = [...own].filter(([at, {content}]) => found.get(at) !== hashOf(content)).map(([at]) => at)
    for (const at of [...own.keys(), ...metadata.keys()]) {
        found.delete(at)
    }
    const inTheWay = [...own.keys(), ...before.keys(), ...metadata.keys()]
    let absent = shown.filter(({id, path: at, hash}) => {
        const isThere = found.get(at) === hash
        if (isThere) {
            found.delete(at)
        }
        return !isThere && !lost.has(hash) && !removed.has(id)
    })
    /** What the samples that wait have or had, as the file of an earlier version stays. */
    const excused = new Set(shown.filter(({hash}) => lost.has(hash)).flatMap(({id}) => [...versionsOf(lab, id)]))
    // An edit of a file that waits becomes a sample beside it when it is recorded, and the file stays until the audio has come. Nothing can be
    // lost by it: this asks for the content to be sound in the store, and only for the place of a sample that has no audio here.
    const store = stored(lab)
    for (const {path: at} of shown.filter(({hash}) => lost.has(hash))) {
        const hash = found.get(at)
        if (hash !== undefined && store.get(hash)?.isSound === true) {
            found.delete(at)
            inTheWay.push(at)
        }
    }
    for (const [at] of [...found].filter(([, hash]) => damaged.has(hash))) {
        // Also that of a sample which is deleted by now.
        found.delete(at)
        inTheWay.push(at)
    }
    // What is not held leaves the folder only if its audio is in the store. It can be missing there if the machine was put back to before an edit
    // was recorded, and then hears of that change from others: the file is the only copy here, so it stays and is told of.
    for (const {id, path: at} of samples(lab).filter(({path: name}) => !holds(name))) {
        const hash = found.get(at)
        if (hash !== undefined && store.get(hash)?.isSound !== true && [...versionsOf(lab, id)].includes(hash)) {
            found.delete(at)
            inTheWay.push(at)
        }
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
    return {
        absent, unexplained: [...found.keys()], altered,
        mayKeep: name => inTheWay.some(at => touches(at, name)) || shown.some(({id, path: at}) => at === name && edited.has(id)),
    }
}

/** Whether a machine has had changes from another one that this one has not any more, as it was put back to an earlier copy. */
const wasSetBack = (station: Station, other: Station): boolean => {
    const had = refs(other.lab).get(`refs/machines/${station.lab.id}`)
    return had !== undefined && !contains(station.lab, headOf(station.lab), had)
}

/** Why a sync in which the test does nothing may have trouble with another machine, as things are before it. */
export const mayHaveTrouble = (from: Station, to: Station): boolean =>
    from.known.damaged.size + to.known.damaged.size > 0 || wasSetBack(from, to) || wasSetBack(to, from)

/** Keeps in mind which changes of each machine have ever been on another one. */
export function noteShared({stations}: Pick<Fleet, 'stations'>): void {
    for (const {lab, known: {shared}} of stations) {
        const ours = lines(git(lab, ['rev-list', MAIN])).filter(change => !shared.has(change))
        for (const other of stations.filter(each => each.lab !== lab)) {
            if (ours.length > 0) {
                const theirs = new Set(lines(git(other.lab, ['rev-list', '--all'])))
                ours.filter(change => theirs.has(change)).forEach(change => shared.add(change))
            }
        }
    }
}

/**
 * How many changes `status` may say that no other machine has. At most those that no other machine has sent here, which came from there, as
 * the answer to what was sent can be lost. At least those among them that were never seen on another one.
 */
export function unsentOf({lab, known: {shared}}: Station): {readonly least: number; readonly most: number} {
    const received = [...refs(lab).keys()].filter(ref => ref.startsWith('refs/machines/'))
    const own = lines(git(lab, ['rev-list', MAIN, ...received.length > 0 ? ['--not', ...received] : []]))
    return {least: own.filter(change => !shared.has(change)).length, most: own.length}
}
