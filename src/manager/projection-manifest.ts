import {createHash, randomUUID} from "node:crypto"
import {lstat, mkdir, open, readdir, readFile, rm, rmdir, unlink} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushPath, mapLimited, PROBE_PREFIX, replaceFile, thenCleanUp} from "@/manager/files"
import {FolderEntry, FolderState, isStateLine, StateLine} from "@/manager/folder-state"
import {statsIfAny} from "@/manager/layout"
import {numberedFile, numberedFolders} from "@/manager/numbered-files"
import {UUID} from "@/manager/record"
import {ChangeId, LibraryPath} from "@/manager/types"

/*
 * A projection has a folder of its own in aside, which holds everything it has in flight:
 *
 *   manifest.json   the complete plan, written before the sample folder is touched
 *   notes           where the work differs from the plan, each noted before it is done
 *   taken/0/0 ...   files taken out of the sample folder, by their index in the plan, in numbered folders
 *   new/0/0 ...     files to be added, copied from the store, in numbered folders too
 *
 * A file that is here has not arrived. One that is not here is where its last note says, or else where
 * the plan says. So what the sample folder holds never has to be guessed from its files.
 */

/** A place in the sample folder and the state entry for the file there. */
export interface Placement {
    /** The name on disk, relative to the sample folder. */
    readonly name: string
    readonly line: StateLine
}

/** A file that a projection takes out of the sample folder. */
export interface AsideFile extends Placement {
    /** Where it is going; null if it is to be removed. */
    readonly to: Placement | null
}

export interface Changes {
    readonly gone: readonly LibraryPath[]
    readonly set: readonly StateLine[]
}

export interface Manifest {
    readonly version: 2
    readonly head: ChangeId
    /** Identifies the state the projection was given. While that is still the state, the result was not saved. */
    readonly givenState: string
    /** The entries of all files that are not moved or added here, as changes to the given state. */
    readonly others: Changes
    readonly files: readonly AsideFile[]
    readonly adds: readonly Placement[]
    /** Files that an earlier interrupted projection had to put beside their path. */
    readonly beside: readonly LibraryPath[]
    /** Folders on disk that files are taken from, to be removed if that leaves them empty. */
    readonly emptied: readonly string[]
    /** The aside folder of the interrupted projection that this one goes on from and replaces. */
    readonly replaces: string | null
}

/** Where one file goes instead of where the plan says. */
export type Verdict =
    | {readonly index: number; readonly goes: 'back' | 'elsewhere'; readonly name: string; readonly line: StateLine}
    /** Beside its old path, which was occupied. It has no entry any more. */
    | {readonly index: number; readonly goes: 'beside'; readonly name: string}
    /** Removed, because its old path was occupied and its content is stored. */
    | {readonly index: number; readonly goes: 'nowhere'}

export type Note =
    | Verdict
    /** Every file has been taken out. From now on files are removed. */
    | {readonly phase: 'removing'}
    /** Every file to be removed is gone or has a verdict. From now on files are placed. */
    | {readonly phase: 'placing'}
    /** Interrupted before placing: every file goes back, except those already gone. */
    | {readonly phase: 'returning'; readonly gone: readonly number[]}

export interface Aside {
    readonly dir: string
    readonly manifest: Manifest
    /** Writes notes down; when it returns, they are on the disk. */
    note(...notes: readonly Note[]): Promise<void>
    readonly phase: 'taking' | 'removing' | 'placing' | 'returning'
    readonly gone: ReadonlySet<number>
    readonly verdicts: ReadonlyMap<number, Verdict>
}

const MANIFEST = 'manifest.json'
const NOTES = 'notes'
const TAKEN = 'taken'
const NEW = 'new'
const PEEKS = 4
const FILES_AT_ONCE = 8
const OURS = new RegExp(`^(manifest\\.json(\\.new-.*)?|notes|taken|new|${PROBE_PREFIX}.*)$`)
const INDEX = /^(0|[1-9][0-9]*)$/

/** Identifies a state by its content. */
export function identify(state: FolderState): string {
    const digest = createHash('sha256').update(JSON.stringify(state.applied))
    for (const [name, {id, hash, size, mtimeMs, uncertain}] of state.entries) {
        digest.update(JSON.stringify([name, id, hash, size, mtimeMs, ...uncertain ? [uncertain] : []]))
    }
    return digest.digest('hex')
}

export function changesBetween(before: ReadonlyMap<LibraryPath, FolderEntry>,
    after: ReadonlyMap<LibraryPath, FolderEntry>): Changes {
    const same = (a: FolderEntry | undefined, b: FolderEntry): boolean => a === b || (a !== undefined
        && a.id === b.id && a.hash === b.hash && a.size === b.size && a.mtimeMs === b.mtimeMs
        && a.uncertain === b.uncertain)
    return {
        gone: [...before.keys()].filter(name => !after.has(name)),
        set: [...after].filter(([name, entry]) => !same(before.get(name), entry))
            .map(([name, entry]) => ({path: name, ...entry})),
    }
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null
}

function isStrings(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isPlacement(value: unknown): value is Placement {
    return isObject(value) && 'name' in value && typeof value.name === 'string'
        && 'line' in value && isStateLine(value.line)
}

function isAsideFile(value: unknown): value is AsideFile {
    return isPlacement(value) && 'to' in value && (value.to === null || isPlacement(value.to))
}

function isManifest(value: unknown): value is Manifest {
    return isObject(value)
        && 'version' in value && value.version === 2
        && 'head' in value && typeof value.head === 'string'
        && 'givenState' in value && typeof value.givenState === 'string'
        && 'others' in value && isObject(value.others)
        && 'gone' in value.others && isStrings(value.others.gone)
        && 'set' in value.others && Array.isArray(value.others.set) && value.others.set.every(isStateLine)
        && 'files' in value && Array.isArray(value.files) && value.files.every(isAsideFile)
        && 'adds' in value && Array.isArray(value.adds) && value.adds.every(isPlacement)
        && 'beside' in value && isStrings(value.beside)
        && 'emptied' in value && isStrings(value.emptied)
        && 'replaces' in value && (value.replaces === null || typeof value.replaces === 'string')
}

function isNote(value: unknown): value is Note {
    if (!isObject(value)) {
        return false
    }
    if ('phase' in value) {
        return value.phase === 'removing' || value.phase === 'placing' || (value.phase === 'returning'
            && 'gone' in value && Array.isArray(value.gone) && value.gone.every(Number.isSafeInteger))
    }
    if (!('index' in value && Number.isSafeInteger(value.index) && 'goes' in value)) {
        return false
    }
    return value.goes === 'nowhere'
        || (value.goes === 'beside' && 'name' in value && typeof value.name === 'string')
        || ((value.goes === 'back' || value.goes === 'elsewhere') && isPlacement(value))
}

/** The notes as far as they were completed: what a cut-off one announces has not been done. */
async function readNotes(file: string): Promise<Note[]> {
    const notes: Note[] = []
    for (const text of (await readFile(file, 'utf8')).split('\n').slice(0, -1)) {
        let value: unknown
        try {
            value = JSON.parse(text)
        } catch {
            continue
        }
        if (!isNote(value)) {
            throw new ManagerError('BAD_RECORD', `${file} is not as this program writes it`, [file])
        }
        notes.push(value)
    }
    return notes
}

function asAside(dir: string, manifest: Manifest, earlier: readonly Note[]): Aside {
    let phase: Aside['phase'] = 'taking'
    let gone: ReadonlySet<number> = new Set()
    const verdicts = new Map<number, Verdict>()

    function apply(note: Note): void {
        if (!('phase' in note)) {
            verdicts.set(note.index, note)
            return
        }
        phase = note.phase
        if (note.phase === 'returning') {
            gone = new Set(note.gone)
            // Nothing has been placed, so nothing is elsewhere yet.
            verdicts.forEach((verdict, index) => verdict.goes === 'elsewhere' && verdicts.delete(index))
        }
    }

    earlier.forEach(apply)
    return {
        dir, manifest, verdicts,
        get phase() {
            return phase
        },
        get gone() {
            return gone
        },
        note: async (...notes) => {
            const handle = await open(path.join(dir, NOTES), 'a')
            await thenCleanUp(async () => {
                // Starts a line of its own even if an interruption cut the last one off.
                await handle.writeFile(notes.map(note => `\n${JSON.stringify(note)}\n`).join(''))
                await handle.sync()
            }, () => handle.close())
            notes.forEach(apply)
        },
    }
}

async function namesIn(dir: string): Promise<string[]> {
    try {
        return (await readdir(dir)).filter(name => name !== '.DS_Store')
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return []
        }
        throw e
    }
}

/** The names of the projections' own folders. Anything else there is not of this program. */
async function projectionsIn(aside: string): Promise<string[]> {
    return (await namesIn(aside)).filter(name => UUID.test(name))
}

/** All that is in the numbered folders there, as paths below the given folder. */
async function namesBelow(dir: string): Promise<string[]> {
    const names = await mapLimited(await namesIn(dir), FILES_AT_ONCE,
        async folder => (await namesIn(path.join(dir, folder))).map(name => path.join(folder, name)))
    return names.flat()
}

async function indexesIn(dir: string): Promise<Set<number>> {
    const names = (await namesBelow(dir)).map(name => path.basename(name))
    return new Set(names.filter(name => INDEX.test(name)).map(Number).sort((a, b) => a - b))
}

/** The indexes of the files that are still in the projection's folder. */
export function filesIn(dir: string): Promise<Set<number>> {
    return indexesIn(path.join(dir, TAKEN))
}

export function addsIn(dir: string): Promise<Set<number>> {
    return indexesIn(path.join(dir, NEW))
}

export function asideFile(dir: string, index: number): string {
    return numberedFile(path.join(dir, TAKEN), index)
}

export function addedFile(dir: string, index: number): string {
    return numberedFile(path.join(dir, NEW), index)
}

/** Returns once the names of the files that were taken, of this many at most, are on the disk. */
export async function flushTaken(dir: string, count: number): Promise<void> {
    await flushFolders(path.join(dir, TAKEN), count)
}

/** The same of the files to be added. */
export async function flushAdded(dir: string, count: number): Promise<void> {
    await flushFolders(path.join(dir, NEW), count)
}

async function flushFolders(dir: string, count: number): Promise<void> {
    if (count > 0) {
        await mapLimited(numberedFolders(dir, count), FILES_AT_ONCE, flushPath)
        await flushPath(dir)
    }
}

/** Removes a projection's folder. Refuses if it holds files taken from the sample folder. */
export async function discardAside(dir: string): Promise<void> {
    const names = await namesIn(dir)
    const probes = await namesBelow(path.join(dir, TAKEN))
    if (!names.every(name => OURS.test(name)) || !probes.every(name => path.basename(name).startsWith(PROBE_PREFIX))) {
        throw new ManagerError('BAD_RECORD', `${dir} holds files but nothing says where they belong`, [dir])
    }
    // The manifest first: without it the rest means nothing.
    for (const name of names.filter(name => ![NOTES, NEW, TAKEN].includes(name))) {
        await unlink(path.join(dir, name))
    }
    for (const name of [NOTES, NEW, '.DS_Store']) {
        await rm(path.join(dir, name), {recursive: true, force: true})
    }
    if (names.includes(TAKEN)) {
        // Never with anything else that is in them: these are the folders for files of the owner.
        const taken = path.join(dir, TAKEN)
        for (const probe of probes) {
            await rm(path.join(taken, probe), {force: true})
        }
        for (const folder of [...(await namesIn(taken)).map(name => path.join(taken, name)), taken]) {
            await rm(path.join(folder, '.DS_Store'), {force: true})
            await rmdir(folder)
        }
    }
    await rmdir(dir)
}

/** A folder for a new projection. Until it has its manifest, it means nothing. */
export async function makeAsideFolder(aside: string): Promise<string> {
    const dir = path.join(aside, randomUUID())
    await mkdir(dir, {recursive: true})
    await flushPath(aside)
    await flushPath(path.dirname(aside))
    return dir
}

/** Begins the projection: when it returns, the manifest is on the disk. */
export async function beginAside(dir: string, manifest: Manifest): Promise<Aside> {
    await (await open(path.join(dir, NOTES), 'wx')).close()
    for (const folder of numberedFolders(path.join(dir, TAKEN), manifest.files.length)) {
        await mkdir(folder, {recursive: true})
    }
    await flushTaken(dir, manifest.files.length)
    await replaceFile(path.join(dir, MANIFEST), handle => handle.writeFile(JSON.stringify(manifest)))
    return asAside(dir, manifest, [])
}

async function readManifest(file: string): Promise<Manifest> {
    let value: unknown
    try {
        value = JSON.parse(await readFile(file, 'utf8'))
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            throw e
        }
        throw new ManagerError('BAD_RECORD', `Cannot read ${file}: ${String(e)}`, [file])
    }
    if (!isManifest(value)) {
        throw new ManagerError('BAD_RECORD', `${file} is not as this program writes it`, [file])
    }
    return value
}

/** The one projection that may be unfinished or unsaved, and the folders of those that never began or were replaced. */
async function findAside(aside: string): Promise<{current: Aside | null; left: readonly string[]}> {
    const found: Aside[] = []
    const left: string[] = []
    for (const name of await projectionsIn(aside)) {
        const dir = path.join(aside, name)
        if ((await namesIn(dir)).includes(MANIFEST)) {
            found.push(asAside(dir, await readManifest(path.join(dir, MANIFEST)), await readNotes(path.join(dir, NOTES))))
        } else {
            left.push(dir)
        }
    }
    const replaced = new Set(found.map(({manifest}) => manifest.replaces))
    const isReplaced = ({dir}: Aside): boolean => replaced.has(path.basename(dir))
    const current = found.filter(each => !isReplaced(each))
    if (current.length > 1) {
        throw new ManagerError('BAD_RECORD', `More than one unfinished projection in ${aside}`, current.map(({dir}) => dir))
    }
    return {current: current[0] ?? null, left: [...left, ...found.filter(isReplaced).map(({dir}) => dir)]}
}

/** The one projection that may be unfinished or unsaved. Discards those that never began or were replaced. */
export async function openAside(aside: string): Promise<Aside | null> {
    const {current, left} = await findAside(aside)
    for (const dir of left) {
        await discardAside(dir)
    }
    return current
}

/** The same without changing anything. Needs no lock: a folder that another process removes meanwhile is passed over. */
export async function peekAside(aside: string): Promise<Aside | null> {
    for (let attempt = 1; ; attempt++) {
        try {
            return (await findAside(aside)).current
        } catch (e) {
            if (errorCode(e) !== 'ENOENT' || attempt === PEEKS) {
                throw e
            }
        }
    }
}

/**
 * Changes with every file that a projection takes out of the sample folder, places or removes: each of these shows in its
 * own folder, a placement also between its two steps, when the file has both names. Needs no lock.
 */
export async function progressOf(aside: string): Promise<string> {
    const digest = createHash('sha256')
    for (const name of (await projectionsIn(aside)).sort()) {
        const names = (await namesIn(path.join(aside, name))).sort()
        // Without its manifest it has not begun, and only gathers what it will need.
        if (!names.includes(MANIFEST)) {
            continue
        }
        const numbered = await mapLimited([TAKEN, NEW], FILES_AT_ONCE,
            async folder => (await namesBelow(path.join(aside, name, folder))).sort().map(each => path.join(folder, each)))
        const files = [...names.filter(each => each !== NEW && each !== TAKEN), ...numbered.flat()]
        const links = await mapLimited(files, FILES_AT_ONCE, async file => {
            const found = await statsIfAny(lstat, path.join(aside, name, file))
            return found && [found.nlink, found.size]
        })
        digest.update(JSON.stringify([name, files, links]))
    }
    return digest.digest('hex')
}

/** Whether the caller saved what the projection returned, so that its folder is no longer needed. */
export async function isSaved({dir, manifest}: Aside, state: FolderState): Promise<boolean> {
    // The head alone does not tell: the same head may be projected again, to finish what was blocked.
    return state.applied === manifest.head && (await filesIn(dir)).size === 0
        && identify(state) !== manifest.givenState
}
