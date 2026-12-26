/** What the random sessions know of every file that an owner wrote: which sample it is an edit of, or that it is of none. */
import fs from "node:fs"
import path from "node:path"
import {FolderScan} from "@/manager/folder-scanner"
import {loadState} from "@/manager/folder-state"
import {batchObjects} from "@/manager/journal/git"
import {parseRecord} from "@/manager/record"
import {ContentHash, Plan, SampleId} from "@/manager/types"
import {LibraryLab, runner} from "./library-lab"
import {hashOf} from "./sample-folder"
import type {Station, Tally} from "./session-checks"
import {journalOf, stateOf} from "./twin-lab"

/** What a file that its owner wrote belongs to. */
export interface Origin {
    /** What it holds since. */
    readonly content: string
    /** The sample and the version that was edited; null if the file belongs to no sample. */
    readonly edited: {readonly id: SampleId; readonly hash: ContentHash} | null
    /** False if the version need not be known any more: the state was lost since, or a change was pending. */
    readonly isSure: boolean
    /** Whether the state was lost while the sample was not at the file's path, so that the file may count as new. */
    readonly mayBeForgotten: boolean
}

/** `null` if the test cannot tell. */
type Belonging = Pick<Origin, 'edited' | 'isSure'> | null

const OF_NONE: Pick<Origin, 'edited' | 'isSure'> = {edited: null, isSure: true}

export const inode = (file: string): number => fs.statSync(file).ino

/** What a file that is not recorded belongs to, if the test knows that. */
export function originOf({origins}: Station, file: string): Origin | null {
    const origin = origins.get(inode(file))
    return origin?.content === fs.readFileSync(file, 'utf8') ? origin : null
}

/** The samples that ever had each content, conflict copies among them, whether they still have it or not. */
async function samplesByContent(lab: LibraryLab): Promise<ReadonlyMap<ContentHash, ReadonlySet<SampleId>>> {
    const git = (args: readonly string[], input?: readonly string[]): Promise<Buffer> =>
        runner.run('git', [`--git-dir=${journalOf(lab)}`, ...args], input === undefined ? {} : {input})
    const log = await git(['log', '--raw', '--root', '--no-renames', '--no-abbrev', '-z', '--diff-merges=first-parent',
        '--format=', 'refs/heads/main', '--', 'records'])
    const versions = [...log.toString().matchAll(/:\d{6} \d{6} [0-9a-f]+ ([0-9a-f]+) [AM]\0([^\0]+)\0/g)]
        .map(([, oid, file]) => ({oid, id: path.posix.basename(file)}))
    const found = new Map<ContentHash, Set<SampleId>>()
    const texts = [...batchObjects(await git(['cat-file', '--batch'], versions.map(({oid}) => `${oid}\n`)))]
    versions.forEach(({id}, index) => {
        const {content: {hash}} = parseRecord(id, (texts[index] ?? '').toString())
        found.set(hash, (found.get(hash) ?? new Set()).add(id))
    })
    return found
}

/** What a file belongs to that its owner is about to write over. */
async function belongingOf(station: Station, name: string): Promise<Belonging> {
    const {lab, library, secret} = station
    const content = lab.read(name)
    const hash = hashOf(content)
    const before = originOf(station, path.join(lab.folder, name))
    const {pending, waiting, scan: {edited, unknown}} = await library.status()
    const owners = [...(await samplesByContent(lab)).get(hash) ?? []]
    const listed = (await library.list(name)).find(record => record.path === name && record.content.hash === hash)
    if (pending) {
        if (before) {
            // An unfinished change may have recorded it. If it did so as another sample, the file can belong to either.
            const isSame = owners.length === 1 && owners[0] === before.edited?.id
            return owners.length === 0 ? before : isSame ? {edited: {id: owners[0], hash}, isSure: false} : null
        }
        // Of several samples with this audio, only the one that is at this path before and after the change is sure.
        const then = (await loadState(stateOf(lab)))?.entries.get(name)
        const [only, ...others] = owners.length === 1 ? owners : [listed?.id, ...then?.hash === hash ? [then.id] : []]
        return only !== undefined && others.every(id => id === only) ? {edited: {id: only, hash}, isSure: false} : null
    }
    if (edited.some(edit => edit.path === name)) {
        return before
    }
    if (unknown.includes(name)) {
        return OF_NONE
    }
    if (listed && !waiting.includes(name)) {
        return {edited: {id: listed.id, hash}, isSure: true}
    }
    if (secret.has(content)) {
        return before
    }
    if (before?.edited) {
        // It was recorded beside its sample, but stays that one's file because the sample's own audio is not here.
        return {edited: {id: before.edited.id, hash}, isSure: before.isSure}
    }
    return owners.length === 1 ? {edited: {id: owners[0], hash}, isSure: true} : null
}

/** What a file belongs to that its owner is about to put where there is none. */
async function belongingAt({lab, library, removed}: Station, name: string): Promise<Belonging> {
    const {pending} = await library.status()
    const entry = (await loadState(stateOf(lab)))?.entries.get(name)
    if (pending) {
        return entry || removed.has(name) ? null : OF_NONE
    }
    // Where the owner took a sample's file away, another one counts as an edit of that sample.
    return entry ? {edited: {id: entry.id, hash: entry.hash}, isSure: true} : OF_NONE
}

/** Has the owner write a file, and notes what it belongs to. */
export async function writeAsOwner(station: Station, tally: Tally, name: string, content: string,
    write: () => void): Promise<void> {
    const file = path.join(station.lab.folder, name)
    const belonging = station.lab.has(name) ? await belongingOf(station, name) : await belongingAt(station, name)
    write()
    station.origins.delete(inode(file))
    if (belonging) {
        station.origins.set(inode(file), {...belonging, content, mayBeForgotten: false})
    } else {
        tally.originsUnknown++
    }
}

/** Notes that the owner gave a file a name of its own, by which it belongs to no sample any more. */
export function setApart({lab, origins}: Station, name: string): void {
    const content = lab.read(name)
    origins.set(inode(path.join(lab.folder, name)), {...OF_NONE, content, mayBeForgotten: false})
}

/**
 * The files, by inode, with an edit that is listed as one of a sample which is not at their path: it was deleted or
 * moved, or another sample waits for the path. If the state is lost, their place does not tell whose edits they are, so
 * such a file may be taken for a new one, or for an uncertain edit of the sample that belongs there.
 */
export async function editsOutOfPlace({lab, library}: Station, edited: FolderScan['edited']): Promise<ReadonlySet<number>> {
    const owners = new Map((await library.list()).map(record => [record.path, record.id]))
    return new Set(edited.filter(({path: name, base}) => owners.get(name) !== base.id)
        .map(({path: name}) => inode(path.join(lab.folder, name))))
}

/** To be called when the state is lost, with what editsOutOfPlace gave before. */
export function forgetState(station: Station, outOfPlace: ReadonlySet<number>): void {
    station.hasLostState = true
    station.origins.forEach((origin, file) => station.origins.set(file,
        {...origin, isSure: false, mayBeForgotten: origin.mayBeForgotten || outOfPlace.has(file)}))
}

/**
 * Every edit is told as one of the sample and the version that it was made from, and the owner's own files as new. After
 * a loss of the state either may be taken for an edit of another sample, but only if that is said to be uncertain.
 */
export async function checkBases(station: Station, tally: Tally): Promise<void> {
    const {lab, library, origins, hasLostState} = station
    const {scan: {edited, unknown}} = await library.status()
    const contents = new Map((await library.list()).map(({id, content}) => [id, content.hash]))
    for (const {path: name, base} of edited) {
        const file = path.join(lab.folder, name)
        const isUncertain = base.uncertain === true
        // Nothing is uncertain that was not guessed.
        expect({name, isUncertain: isUncertain && !hasLostState}).toEqual({name, isUncertain: false})
        const origin = originOf(station, file)
        if (origin === null) {
            tally.basesSkipped++
            continue
        }
        if (origin.edited?.id !== base.id) {
            if (!isUncertain) {
                expect({name, id: base.id}).toEqual({name, id: origin.edited?.id ?? 'of none'})
            }
            tally.wrongButUncertain++
            continue
        }
        tally.basesChecked++
        // Another version may be named if it need not be known, but never the one that recording would then replace.
        const isRight = base.hash === origin.edited.hash || (!origin.isSure && base.hash !== contents.get(base.id))
        expect({name, id: base.id, hash: base.hash, isRight}).toEqual({name, id: base.id, hash: base.hash, isRight: true})
        // From now on it stays with the version named, even if an undo makes that the current one.
        origins.set(inode(file), {...origin, edited: {id: base.id, hash: base.hash}, isSure: true})
    }
    for (const name of unknown) {
        const file = path.join(lab.folder, name)
        const origin = originOf(station, file)
        if (origin === null) {
            tally.basesSkipped++
        } else if (origin.edited === null) {
            tally.ownFilesChecked++
        } else {
            expect({name, mayBeForgotten: origin.mayBeForgotten}).toEqual({name, mayBeForgotten: true})
            origins.set(inode(file), {...origin, edited: null, isSure: true})
            tally.editsForgotten++
        }
    }
}

/**
 * Recording goes on from a sample only with an edit of it, and only if it still has the version that was edited. What is
 * guessed is told in the plan, which then asks.
 */
export async function checkPlan(station: Station, plan: Plan, tally: Tally): Promise<void> {
    const records = new Map((await station.library.list()).map(record => [record.id, record]))
    const uncertain = new Set(plan.uncertain.map(name => path.join(station.lab.folder, name)))
    expect(plan.needsConfirmation || uncertain.size === 0).toBe(true)
    for (const {source, record: {id}} of plan.operation.kind === 'record' ? plan.ingests : []) {
        const current = records.get(id)
        const origin = originOf(station, source)
        if (!current) {
            continue
        }
        if (origin === null) {
            tally.plansSkipped++
        } else if (origin.edited?.id !== id) {
            expect({source, id, isUncertain: uncertain.has(source)}).toEqual({source, id, isUncertain: true})
        } else {
            expect({source, id, hash: current.content.hash}).toEqual({source, id, hash: origin.edited.hash})
        }
    }
}
