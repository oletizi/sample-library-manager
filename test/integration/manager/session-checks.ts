/** What the random sessions of two machines know of each machine, and what must hold for it at any time. */
import fs from "node:fs"
import path from "node:path"
import {FolderScan} from "@/manager/folder-scanner"
import {Journal, openJournal} from "@/manager/journal/git-journal"
import {SampleLibrary} from "@/manager/sample-library"
import {ContentHash, Plan, SampleId} from "@/manager/types"
import {filesIn, LibraryLab, listed, runner} from "./library-lab"
import {hashOf} from "./sample-folder"
import {journalOf, machineOf} from "./twin-lab"

/** What the sessions showed, so that the test can tell whether it tested anything. */
export interface Tally {
    changed: number
    refused: number
    merged: number
    forwarded: number
    interrupted: number
    withoutAudio: number
    withConflicts: number
    withEdits: number
    stateLost: number
    secret: number
    swapped: number
    basesChecked: number
    bypassed: number
    overtaken: number
    resolved: number
}

/** What a file held before its owner edited it, and what it holds since. */
interface Origin {
    readonly content: string
    readonly id: SampleId
    readonly hash: ContentHash
    /** False if the state was lost since, so that the version need not be known any more. */
    readonly isSure: boolean
}

/** A machine, and what the test knows of it. */
export interface Station {
    readonly lab: LibraryLab
    readonly library: SampleLibrary
    /** Contents that its owner has made and not destroyed. */
    readonly precious: Set<string>
    /** Contents written without changing size or time, which only reading the file shows. */
    readonly secret: Set<string>
    /** For each file that the owner edited, by its inode, which it keeps wherever the tool puts it. */
    readonly origins: Map<number, Origin>
    /** Files that the owner removed and that no change had a chance to put back. */
    removed: Set<string>
    /** Contents that the store lacked when the folder last followed the journal. */
    lacking: ReadonlySet<ContentHash>
}

export const openJournalOf = (lab: LibraryLab): Promise<Journal> =>
    openJournal(runner, journalOf(lab), {id: machineOf(lab), name: 'test'}, () => new Date())

export async function recordedContents(lab: LibraryLab): Promise<ReadonlySet<ContentHash>> {
    return new Set((await (await openJournalOf(lab)).contents()).keys())
}

/** Whatever the owner made is still in a file, or is in the history and in the store. */
export async function checkNothingLost({lab, precious}: Station, isKilled = false): Promise<void> {
    const aside = path.join(lab.data, 'aside')
    const held = new Set([...Object.values(lab.snapshot()),
        ...isKilled && fs.existsSync(aside) ? Object.values(filesIn(aside)) : []])
    const recorded = await recordedContents(lab)
    const lost = [...precious].filter(content =>
        !held.has(content) && !(recorded.has(hashOf(content)) && lab.isStored(content)))
    expect(lost).toEqual([])
}

export const storedHere = ({lab}: Station, hash: ContentHash): boolean =>
    fs.existsSync(path.join(lab.data, 'store', hash.slice(0, 2), hash))

export const inode = (file: string): number => fs.statSync(file).ino

/** What a file with an unrecorded edit was made from, if the test knows that. */
export function originOf({origins}: Station, file: string): Origin | null {
    const origin = origins.get(inode(file))
    return origin?.content === fs.readFileSync(file, 'utf8') ? origin : null
}

/**
 * The files, by inode, with an edit of a sample that is not listed at their path: it was deleted or moved, or another
 * sample waits for the path. If the state is lost, nothing tells any more whose they were.
 */
export async function editsOutOfPlace({lab, library}: Station, edited: FolderScan['edited']): Promise<number[]> {
    const owners = new Map((await library.list()).map(record => [record.path, record.id]))
    return edited.filter(({path: name, base}) => owners.get(name) !== base.id)
        .map(({path: name}) => inode(path.join(lab.folder, name)))
}

/** Every edit is told as one of the sample and the version that it was made from. */
export async function checkBases(station: Station, tally: Tally): Promise<void> {
    const {lab, library, origins} = station
    const {scan: {edited, unknown}} = await library.status()
    const contents = new Map((await library.list()).map(({id, content}) => [id, content.hash]))
    for (const {path: name, base} of edited) {
        const origin = originOf(station, path.join(lab.folder, name))
        if (origin === null) {
            continue
        }
        tally.basesChecked++
        // Without the state another version may be named, but never the one that recording would then replace.
        const isRight = base.hash === origin.hash || (!origin.isSure && base.hash !== contents.get(origin.id))
        expect({name, id: base.id, hash: base.hash, isRight}).toEqual({name, id: origin.id, hash: base.hash, isRight: true})
        // From now on it stays with the version named, even if an undo makes that the current one.
        origins.set(inode(path.join(lab.folder, name)), {...origin, hash: base.hash, isSure: true})
    }
    const strays = unknown.filter(name => originOf(station, path.join(lab.folder, name)) !== null)
    expect(strays).toEqual([])
}

/** Recording an edit goes on from a sample only if that still has the version that was edited. */
export async function checkPlan(station: Station, plan: Plan): Promise<void> {
    const records = new Map((await station.library.list()).map(record => [record.id, record]))
    for (const {source, record: {id}} of plan.operation.kind === 'record' ? plan.ingests : []) {
        const current = records.get(id)
        const origin = originOf(station, source)
        if (current && origin) {
            expect({source, id, hash: current.content.hash}).toEqual({source, id: origin.id, hash: origin.hash})
        }
    }
}

/** The folder holds what the library shows, but for what is reported, and that for a reason. */
export async function checkFolder(station: Station): Promise<void> {
    const {lab, library, removed, lacking, secret} = station
    const {pending, waiting, lastCopies, scan: {edited, unknown, missing, unsupported}} = await library.status()
    expect({pending, lastCopies, unsupported}).toEqual({pending: false, lastCopies: [], unsupported: []})
    const files = lab.snapshot()
    const wanted = await listed(library)
    const owners = new Set([...edited.map(edit => edit.path), ...unknown,
        ...Object.keys(files).filter(name => secret.has(files[name]))])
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
