/** What the random sessions of several machines know of each machine, and what must hold for it at any time. */
import fs from "node:fs"
import path from "node:path"
import {Journal, openJournal} from "@/manager/journal/git-journal"
import {SampleLibrary} from "@/manager/sample-library"
import {ContentHash} from "@/manager/types"
import {filesIn, LibraryLab, listed, runner} from "./library-lab"
import {hashOf} from "./sample-folder"
import {Origin} from "./session-origins"
import {journalOf, machineOf} from "./twin-lab"

/** What the sessions showed, so that the test can tell whether it tested anything. */
export interface Tally {
    changed: number
    refused: number
    merged: number
    forwarded: number
    interrupted: number
    withoutAudio: number
    /** How often audio came after its merge and was put in place without a change. */
    arrived: number
    withConflicts: number
    withEdits: number
    stateLost: number
    lostAtRest: number
    secret: number
    swapped: number
    basesChecked: number
    /** Files of the owner's own that were told as new ones. */
    ownFilesChecked: number
    /** Files that were matched with a sample they do not belong to, after the state was lost, and told as uncertain. */
    wrongButUncertain: number
    /** Edits that were told as new files after the state was lost while their sample was not at their path. */
    editsForgotten: number
    /** Files of which the test could not tell, when their owner wrote them, what they belong to. */
    originsUnknown: number
    /** How often such a file was then not compared, in status and in the plan of a record. */
    basesSkipped: number
    plansSkipped: number
    bypassed: number
    overtaken: number
    contested: number
    resolved: number
    /** Samples of which all three machines had a place or a version of their own at the end. */
    threeVersions: number
}

/** A machine, and what the test knows of it. */
export interface Station {
    readonly lab: LibraryLab
    readonly library: SampleLibrary
    /** Contents that its owner has made and not destroyed. */
    readonly precious: Set<string>
    /** Contents written without changing size or time, which only reading the file shows. */
    readonly secret: Set<string>
    /** For each file that the owner wrote, by its inode, which it keeps wherever the tool puts it. */
    readonly origins: Map<number, Origin>
    /** Files that the owner removed and that no change had a chance to put back. */
    removed: Set<string>
    /** Contents that the store lacked when the folder last followed the journal. */
    lacking: ReadonlySet<ContentHash>
    /** Whether the folder's state was ever lost here. */
    hasLostState: boolean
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

/** In the middle of a change, status takes no file of the tool for one of the owner, and misses none but those it removed. */
export async function checkTold({lab, library, precious}: Station, removed: ReadonlySet<string>): Promise<void> {
    const {scan: {edited, unknown, missing}} = await library.status()
    const files = lab.snapshot()
    const wrong = [...edited.map(edit => edit.path), ...unknown].filter(name => !precious.has(files[name]))
    expect({wrong, missed: missing.filter(name => !removed.has(name))}).toEqual({wrong: [], missed: []})
}

export const storedHere = ({lab}: Station, hash: ContentHash): boolean =>
    fs.existsSync(path.join(lab.data, 'store', hash.slice(0, 2), hash))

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
