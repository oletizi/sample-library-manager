import {createHash, randomUUID} from "node:crypto"
import {lstat, mkdir, readdir, readFile, rmdir, unlink} from "node:fs/promises"
import path from "node:path"
import {BlobStore, hashFile} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushFolder, mapLimited, moveWithoutReplacing, replaceFile} from "@/manager/files"
import {isIgnored} from "@/manager/folder-scanner"
import {FolderEntry, FolderState, isStateLine, markEdited, StateLine} from "@/manager/folder-state"
import {UUID} from "@/manager/record"
import {ChangeId, LibraryPath} from "@/manager/types"

/** Called after every single file operation of its phase; tests throw from it. */
export type StepListener = (step: 'staged' | 'moved' | 'removed' | 'placed') => void

/** A file that a projection takes out of the sample folder. It waits in the aside folder under its index. */
export interface AsideFile {
    /** Its name on disk before, relative to the sample folder. */
    readonly name: string
    /** Its state entry before. */
    readonly line: StateLine
    /** Where it is going, as a library path and as a name on disk; null if it is to be removed. */
    readonly to: {readonly path: LibraryPath; readonly name: string} | null
}

/** Written before any file moves, and kept until the state that `project` returned has been saved. */
export interface Manifest {
    readonly version: 1
    readonly head: ChangeId
    /** Identifies the state the projection was given. While that is still the state, the result was not saved. */
    readonly givenState: string
    /** What an earlier interrupted projection had already changed, compared with the given state. */
    readonly recovered: {readonly gone: readonly LibraryPath[]; readonly set: readonly StateLine[]}
    /** The aside folder of that earlier projection. This manifest takes its place. */
    readonly replaces: string | null
    readonly files: readonly AsideFile[]
    /** Folders on disk that files are taken from, to be removed if that leaves them empty. */
    readonly emptied: readonly string[]
}

/**
 * A projection's folder in aside. `back` is null until every file has been moved aside, and every file
 * to be removed is removed or put back; from then on it holds the indexes of those put back. Only then
 * are files placed, so it tells whether a file that is not here is at its old path or its new one.
 */
export interface Aside {
    readonly dir: string
    readonly manifest: Manifest
    readonly back: readonly number[] | null
}

export interface FolderWriter {
    /**
     * Moves a file into the sample folder, making parent folders. False, with nothing changed, if the name is
     * taken or something other than a folder, such as a link, is on the way.
     */
    place(from: string, name: string): Promise<boolean>
    /**
     * Returns a file from aside to its old name: true. If that is taken, removes the file if it is stored
     * and unedited: null. Otherwise places it beside, and gives the path of that.
     */
    giveBack(from: string, file: AsideFile): Promise<true | null | LibraryPath>
    /** Notes that a file was taken from the folder, so that flush covers it. */
    left(name: string): void
    /** Removes those of the folders, and of the folders holding them, that hold nothing but .DS_Store. */
    removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<void>
    /** Returns once the names in all changed folders are on the disk. */
    flush(): Promise<void>
}

const MANIFEST = 'manifest.json'
const SETTLED = 'settled.json'
const OURS = /^(manifest|settled)\.json(\.new-.*)?$/
const INDEX = /^(0|[1-9][0-9]*)$/

async function sameFile(a: string, b: string): Promise<boolean> {
    const [one, other] = await Promise.all([lstat(a), lstat(b)])
    return one.ino === other.ino && one.dev === other.dev
}

/** The folders holding a name, the nearest first, without the top one. */
export function foldersAbove(name: string): string[] {
    const found: string[] = []
    for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) {
        found.push(dir)
    }
    return found
}

export function createFolderWriter(folder: string, store: BlobStore): FolderWriter {
    const real = new Set<string>(['.'])
    const changed = new Set<string>()

    /** Whether the name is a folder reached without any link. */
    async function isRealFolder(name: string, create: boolean): Promise<boolean> {
        for (const dir of [...foldersAbove(path.join(name, 'x'))].reverse()) {
            if (real.has(dir)) {
                continue
            }
            try {
                if (!(await lstat(path.join(folder, dir))).isDirectory()) {
                    return false
                }
            } catch (e) {
                if (errorCode(e) !== 'ENOENT') {
                    throw e
                }
                if (!create) {
                    return false
                }
                await mkdir(path.join(folder, dir))
                changed.add(path.dirname(dir))
            }
            real.add(dir)
        }
        return true
    }

    async function place(from: string, name: string): Promise<boolean> {
        const dir = path.dirname(name)
        if (!await isRealFolder(dir, true)) {
            return false
        }
        const target = path.join(folder, name)
        changed.add(dir)
        try {
            await moveWithoutReplacing(from, target)
            return true
        } catch (e) {
            if (!(e instanceof ManagerError && e.code === 'PATH_TAKEN')) {
                throw e
            }
        }
        if (!await sameFile(from, target)) {
            return false
        }
        // An earlier move was interrupted when the file had both names.
        await unlink(from)
        return true
    }

    async function placeBeside(from: string, name: string): Promise<LibraryPath> {
        const {name: stem, ext} = path.parse(name)
        // The top folder can always be entered.
        for (const dir of [...foldersAbove(name), '.']) {
            if (!await isRealFolder(dir, true)) {
                continue
            }
            for (let number = 1; ; number++) {
                const beside = path.join(dir, `${stem} (recovered${number === 1 ? '' : ` ${number}`})${ext}`)
                if (await place(from, beside)) {
                    return beside.normalize('NFC')
                }
            }
        }
        throw new ManagerError('FOLDER_UNAVAILABLE', `Cannot put ${from} back into ${folder}`, [from])
    }

    async function giveBack(from: string, {name, line}: AsideFile): Promise<true | null | LibraryPath> {
        if (await place(from, name)) {
            return true
        }
        const {hash} = await hashFile(from)
        if (hash === line.hash && await store.has(hash)) {
            await unlink(from)
            return null
        }
        return placeBeside(from, name)
    }

    async function removeIfEmpty(name: string): Promise<void> {
        const dir = path.join(folder, name)
        if (!await isRealFolder(name, false)) {
            return
        }
        const entries = await readdir(dir, {withFileTypes: true})
        if (!entries.every(isIgnored)) {
            return
        }
        for (const entry of entries) {
            await unlink(path.join(dir, entry.name))
        }
        try {
            await rmdir(dir)
        } catch (e) {
            // Something was put there just now, so the folder stays.
            if (errorCode(e) === 'ENOTEMPTY') {
                return
            }
            throw e
        }
        changed.add(path.dirname(name))
    }

    async function removeEmpty(folders: Iterable<string>, except: ReadonlySet<string>): Promise<void> {
        const all = new Set<string>()
        for (const name of folders) {
            all.add(name)
            foldersAbove(name).forEach(dir => all.add(dir))
        }
        // On a disk that ignores case, a removed folder may be known under another spelling too.
        const forget = () => {
            real.clear()
            real.add('.')
        }
        forget()
        // The longest first, so that a folder comes after those in it.
        for (const name of [...all].filter(name => !except.has(name)).sort((a, b) => b.length - a.length)) {
            await removeIfEmpty(name)
        }
        forget()
    }

    async function flush(): Promise<void> {
        await mapLimited([...changed], 8, async name => {
            try {
                await flushFolder(path.join(folder, name))
            } catch (e) {
                // Removed again since, or a file took the place of a folder above it.
                if (errorCode(e) !== 'ENOENT' && errorCode(e) !== 'ENOTDIR') {
                    throw e
                }
            }
        })
        changed.clear()
    }

    return {place, giveBack, left: name => void changed.add(path.dirname(name)), removeEmpty, flush}
}

/** Identifies a state by its content. */
export function identify(state: FolderState): string {
    const digest = createHash('sha256').update(JSON.stringify(state.applied))
    for (const [name, {id, hash, size, mtimeMs}] of state.entries) {
        digest.update(JSON.stringify([name, id, hash, size, mtimeMs]))
    }
    return digest.digest('hex')
}

function isStrings(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isAsideFile(value: unknown): value is AsideFile {
    return typeof value === 'object' && value !== null
        && 'name' in value && typeof value.name === 'string'
        && 'line' in value && isStateLine(value.line)
        && 'to' in value && (value.to === null || (typeof value.to === 'object'
            && 'path' in value.to && typeof value.to.path === 'string'
            && 'name' in value.to && typeof value.to.name === 'string'))
}

function isManifest(value: unknown): value is Manifest {
    return typeof value === 'object' && value !== null
        && 'version' in value && value.version === 1
        && 'head' in value && typeof value.head === 'string'
        && 'givenState' in value && typeof value.givenState === 'string'
        && 'recovered' in value && typeof value.recovered === 'object' && value.recovered !== null
        && 'gone' in value.recovered && isStrings(value.recovered.gone)
        && 'set' in value.recovered && Array.isArray(value.recovered.set) && value.recovered.set.every(isStateLine)
        && 'replaces' in value && (value.replaces === null || typeof value.replaces === 'string')
        && 'files' in value && Array.isArray(value.files) && value.files.every(isAsideFile)
        && 'emptied' in value && isStrings(value.emptied)
}

function isSettled(value: unknown): value is {back: number[]} {
    return typeof value === 'object' && value !== null
        && 'back' in value && Array.isArray(value.back) && value.back.every(Number.isSafeInteger)
}

async function readJson<T>(file: string, isValid: (value: unknown) => value is T): Promise<T> {
    let value: unknown
    try {
        value = JSON.parse(await readFile(file, 'utf8'))
    } catch (e) {
        throw new ManagerError('BAD_RECORD', `Cannot read ${file}: ${String(e)}`, [file])
    }
    if (!isValid(value)) {
        throw new ManagerError('BAD_RECORD', `${file} is not as this program writes it`, [file])
    }
    return value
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

/** The indexes of the files still in a projection's aside folder. */
export async function filesIn(dir: string): Promise<number[]> {
    return (await namesIn(dir)).filter(name => INDEX.test(name)).map(Number).sort((a, b) => a - b)
}

/** Removes a projection's folder. Refuses if it holds anything but our own notes. */
export async function discardAside(dir: string): Promise<void> {
    const names = await namesIn(dir)
    if (!names.every(name => OURS.test(name))) {
        throw new ManagerError('BAD_RECORD', `${dir} holds files but nothing says where they belong`, [dir])
    }
    // The manifest first: without it the rest means nothing.
    for (const name of [...names].sort()) {
        await unlink(path.join(dir, name))
    }
    try {
        await unlink(path.join(dir, '.DS_Store'))
    } catch (e) {
        if (errorCode(e) !== 'ENOENT') {
            throw e
        }
    }
    await rmdir(dir)
}

/** Makes a projection's folder; when it returns, the manifest is on the disk. */
export async function createAside(aside: string, manifest: Manifest): Promise<Aside> {
    const dir = path.join(aside, randomUUID())
    await mkdir(dir, {recursive: true})
    await flushFolder(aside)
    await flushFolder(path.dirname(aside))
    await replaceFile(path.join(dir, MANIFEST), handle => handle.writeFile(JSON.stringify(manifest)))
    return {dir, manifest, back: null}
}

/** Notes, on the disk, that files are about to be placed, and which ones went back instead. */
export async function settle(dir: string, back: readonly number[]): Promise<void> {
    await replaceFile(path.join(dir, SETTLED), handle => handle.writeFile(JSON.stringify({back})))
}

/** The one projection that may be unfinished or unsaved. Discards those that never began or were replaced. */
export async function openAside(aside: string): Promise<Aside | null> {
    const found: Aside[] = []
    for (const name of (await namesIn(aside)).filter(name => UUID.test(name))) {
        const dir = path.join(aside, name)
        const names = await namesIn(dir)
        if (!names.includes(MANIFEST)) {
            await discardAside(dir)
            continue
        }
        found.push({
            dir,
            manifest: await readJson(path.join(dir, MANIFEST), isManifest),
            back: names.includes(SETTLED) ? (await readJson(path.join(dir, SETTLED), isSettled)).back : null,
        })
    }
    const replaced = new Set(found.map(({manifest}) => manifest.replaces))
    const current = found.filter(({dir}) => !replaced.has(path.basename(dir)))
    if (current.length > 1) {
        throw new ManagerError('BAD_RECORD', `More than one unfinished projection in ${aside}`, current.map(({dir}) => dir))
    }
    for (const {dir} of found.filter(({dir}) => replaced.has(path.basename(dir)))) {
        await discardAside(dir)
    }
    return current[0] ?? null
}

/** Whether the caller saved what the projection returned, so that its notes are no longer needed. */
export async function isSaved({dir, manifest}: Aside, state: FolderState): Promise<boolean> {
    const {files, recovered, head, givenState} = manifest
    if (state.applied !== head || (await filesIn(dir)).length > 0) {
        return false
    }
    // The head alone does not tell: the same head may be projected again, to finish what was blocked.
    return files.length + recovered.gone.length + recovered.set.length === 0 || identify(state) !== givenState
}

export interface Recovery {
    /** The entries of the given state, brought up to date with where the files are now. */
    readonly entries: ReadonlyMap<LibraryPath, FolderEntry>
    /** Files that had to be given another name. */
    readonly kept: readonly LibraryPath[]
}

/**
 * Returns every file of an unfinished projection to the sample folder: to its old path if placing had not
 * begun, or else to its new one. Can itself be interrupted and run again.
 */
export async function recover(
    unfinished: Aside, state: FolderState, writer: FolderWriter, onStep: StepListener): Promise<Recovery> {
    const {dir, manifest: {files, recovered}} = unfinished
    const entries = new Map(state.entries)
    const kept: LibraryPath[] = []
    recovered.gone.forEach(name => entries.delete(name))
    recovered.set.forEach(({path: name, ...entry}) => entries.set(name, entry))
    const here = new Set(await filesIn(dir))
    if ([...here].some(index => index >= files.length)) {
        throw new ManagerError('BAD_RECORD', `${dir} holds files that its manifest does not list`, [dir])
    }

    async function giveBack(index: number): Promise<void> {
        const file = files[index]
        const outcome = await writer.giveBack(path.join(dir, `${index}`), file)
        const {path: name, ...entry} = file.line
        if (outcome === true) {
            entries.set(name, entry)
        } else if (outcome !== null) {
            kept.push(outcome)
        }
        onStep(outcome === null ? 'removed' : 'placed')
    }

    if (unfinished.back === null) {
        // Those not here have not been moved yet, or were put back or removed.
        here.forEach(index => entries.delete(files[index].line.path))
        for (const index of here) {
            await giveBack(index)
        }
        return {entries, kept}
    }

    const back = new Set(unfinished.back)
    files.forEach(({line}) => entries.delete(line.path))
    files.forEach(({line: {path: name, ...entry}}, index) => {
        if (back.has(index) && !here.has(index)) {
            entries.set(name, markEdited(entry))
        }
    })
    for (const [index, {to, line: {path: _, ...entry}}] of files.entries()) {
        if (to === null || back.has(index)) {
            continue
        }
        if (here.has(index)) {
            if (!await writer.place(path.join(dir, `${index}`), to.name)) {
                back.add(index)
                await settle(dir, [...back])
                continue
            }
            onStep('placed')
        }
        entries.set(to.path, entry)
    }
    for (const index of [...here].filter(index => back.has(index) || files[index].to === null)) {
        await giveBack(index)
    }
    return {entries, kept}
}
