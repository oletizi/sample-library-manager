import {randomUUID} from "node:crypto"
import {chmod, lstat, mkdir, readdir, rename, rm, stat, unlink} from "node:fs/promises"
import path from "node:path"
import {BlobStore, hashFile} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {FileCloner} from "@/manager/file-cloner"
import {errorCode, flushFile, mapLimited, thenCleanUp} from "@/manager/files"
import {DiskFile, FolderListing, hashDiskFiles, listFolder, locate, looksUnchanged} from "@/manager/folder-scanner"
import {FolderEntry, FolderState, isEdited, markEdited} from "@/manager/folder-state"
import {pathKey} from "@/manager/paths"
import {
    Aside, AsideFile, createAside, createFolderWriter, discardAside, foldersAbove, FolderWriter, identify,
    isSaved, Manifest, openAside, recover, settle, StepListener,
} from "@/manager/projection-manifest"
import {ChangeId, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export type {StepListener} from "@/manager/projection-manifest"

export interface Projection {
    /** One entry for each file the tool stands behind. The caller saves it. */
    readonly state: FolderState
    /** Files written from the store. */
    readonly written: number
    readonly removed: number
    /**
     * Files left alone where the journal wanted something else, because they hold unrecorded edits or are
     * unknown, paths that something in the way made unusable, and files that had to be put beside their path.
     */
    readonly kept: readonly LibraryPath[]
}

export interface Projector {
    /**
     * Makes the sample folder hold the live records. A file whose content is neither what the state says nor
     * in `recorded`, the contents just added to the journal, is never replaced or removed. If this is
     * interrupted or throws, running it again with the same saved state finishes the work. The caller must
     * hold the library's lock.
     */
    project(head: ChangeId, records: Iterable<SampleRecord>, state: FolderState,
        recorded?: ReadonlySet<ContentHash>): Promise<Projection>
}

interface Target {
    readonly path: LibraryPath
    /** The name on disk: an existing folder keeps the Unicode form it has there. */
    readonly name: string
}

/** A sample whose content has to come from the store. */
interface Add {
    readonly record: SampleRecord
    readonly to: Target
}

/** A file to take out of the folder, to its new path or to be removed. */
interface Outgoing {
    readonly file: AsideFile
    /** The entry for it from now on, at its new path or, if it has to stay, at its old one. */
    readonly entry: FolderEntry
}

interface Move extends Outgoing {
    readonly to: Target
    readonly wanted: ContentHash
}

/** What a projection does. The parts that change as it goes on are changed in place. */
interface Plan {
    /** Entries of the files that stay where they are. */
    readonly entries: Map<LibraryPath, FolderEntry>
    readonly kept: Set<LibraryPath>
    /** Keys of paths where a file stays although the journal has it elsewhere, or not at all. */
    readonly staying: Set<string>
    readonly moves: readonly Move[]
    readonly removals: readonly Outgoing[]
    readonly adds: readonly Add[]
}

interface Staged extends Add {
    readonly file: string
    readonly entry: FolderEntry
}

const FILES_AT_ONCE = 8
const STAGING_PREFIX = 'project-'

/** Separates what cannot go where it should, because something stays at that path or on the way to it. */
function splitBlocked<T extends {readonly to: Target}>(items: readonly T[], staying: ReadonlySet<string>): [T[], T[]] {
    const free: T[] = []
    const blocked: T[] = []
    for (const item of items) {
        const inTheWay = [item.to.path, ...foldersAbove(item.to.path)].some(name => staying.has(pathKey(name)))
        const list = inTheWay ? blocked : free
        list.push(item)
    }
    return [free, blocked]
}

/** Leaves out what is blocked. A blocked move stays at its old path, and so may block another in turn. */
function settleBlocked<A extends Add>(moves: readonly Move[], adds: readonly A[], staying: Set<string>): {
    moves: Move[]; adds: A[]; blockedMoves: Move[]; blockedPaths: LibraryPath[]
} {
    let free = [...moves]
    const blockedMoves: Move[] = []
    for (let more = staying.size > 0; more;) {
        const [stillFree, blocked] = splitBlocked(free, staying)
        blocked.forEach(move => {
            staying.add(pathKey(move.file.line.path))
            blockedMoves.push(move)
        })
        free = stillFree
        more = blocked.length > 0
    }
    const [freeAdds, blockedAdds] = splitBlocked(adds, staying)
    return {
        moves: free, adds: freeAdds, blockedMoves,
        blockedPaths: [...blockedMoves, ...blockedAdds].map(({to}) => to.path),
    }
}

/** What an interrupted projection changed, for the manifest of the one that goes on from there. */
function difference(before: ReadonlyMap<LibraryPath, FolderEntry>,
    after: ReadonlyMap<LibraryPath, FolderEntry>): Manifest['recovered'] {
    return {
        gone: [...before.keys()].filter(name => !after.has(name)),
        set: [...after].filter(([name, entry]) => before.get(name) !== entry).map(([name, entry]) => ({path: name, ...entry})),
    }
}

async function requireFolder(folder: string): Promise<void> {
    try {
        if ((await stat(folder)).isDirectory()) {
            return
        }
    } catch (e) {
        if (errorCode(e) !== 'ENOENT') {
            throw e
        }
    }
    throw new ManagerError('FOLDER_UNAVAILABLE', `There is no sample folder at ${folder}`, [folder])
}

/** Gives a path the name it should have on disk, in the Unicode form of the folders that exist already. */
function diskNames(folders: readonly string[]): (to: LibraryPath) => Target {
    const byPath = new Map<LibraryPath, string>()
    for (const name of folders) {
        const nfc = name.normalize('NFC')
        if (name === nfc || !byPath.has(nfc)) {
            byPath.set(nfc, name)
        }
    }
    return to => {
        const existing = foldersAbove(to).find(dir => byPath.has(dir))
        const name = existing === undefined ? undefined : byPath.get(existing)
        return {path: to, name: existing === undefined || name === undefined ? to : name + to.slice(existing.length)}
    }
}

export function createProjector(deps: {
    folder: string; aside: string; staging: string; store: BlobStore; cloner: FileCloner; onStep?: StepListener
}): Projector {
    const {folder, aside, staging, store, cloner} = deps
    const onStep: StepListener = deps.onStep ?? (() => undefined)

    /** Finds what is in the way of targets that no file of ours is leaving. */
    function obstacles(listing: FolderListing, trackedKeys: ReadonlySet<string>): (to: Target) => Promise<boolean> {
        const unsupported = new Set(listing.unsupported.map(name => name.normalize('NFC')))
        const kinds = new Map<string, Promise<'folder' | 'file' | 'other' | 'none'>>()

        async function look(name: string): Promise<'folder' | 'file' | 'other' | 'none'> {
            try {
                const found = await lstat(path.join(folder, name))
                return found.isDirectory() ? 'folder' : found.isFile() ? 'file' : 'other'
            } catch (e) {
                if (errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR') {
                    return 'none'
                }
                throw e
            }
        }

        return async to => {
            if ([to.path, ...foldersAbove(to.path)].some(name => unsupported.has(name))) {
                return true
            }
            // The disk itself is asked too: it may treat names as equal that differ in letter case.
            for (const name of foldersAbove(to.name)) {
                const kind = kinds.get(name) ?? look(name)
                kinds.set(name, kind)
                if (await kind === 'other' || (await kind === 'file' && !trackedKeys.has(pathKey(name)))) {
                    return true
                }
            }
            return await look(to.name) === 'other'
        }
    }

    /** Decides about every file in the state, from its content where the size or time has changed. */
    async function classify(records: Iterable<SampleRecord>, before: ReadonlyMap<LibraryPath, FolderEntry>,
        recorded: ReadonlySet<ContentHash>, listing: FolderListing,
        tracked: ReadonlyMap<LibraryPath, DiskFile>): Promise<Plan> {
        const live = new Map<SampleId, SampleRecord>()
        for (const record of records) {
            if (!record.deleted) {
                live.set(record.id, record)
            }
        }
        /** A sample can have a second file, an edit that was kept. The one at the sample's path counts. */
        const mainPath = new Map<SampleId, LibraryPath>()
        for (const name of tracked.keys()) {
            const id = before.get(name)?.id
            if (id !== undefined && (!mainPath.has(id) || live.get(id)?.path === name)) {
                mainPath.set(id, name)
            }
        }
        const doubtful: DiskFile[] = []
        for (const [name, file] of tracked) {
            const entry = before.get(name)
            if (entry && !looksUnchanged(file, entry)) {
                doubtful.push(file)
            }
        }
        const read = await hashDiskFiles(folder, doubtful)
        const hashes = new Map(doubtful.map((file, index) => [file, read[index]]))

        const targetOf = diskNames(listing.folders)
        const entries = new Map<LibraryPath, FolderEntry>()
        const kept = new Set<LibraryPath>()
        const staying = new Set<string>()
        const moves: Move[] = []
        const removals: Outgoing[] = []
        const done = new Set<SampleId>()

        for (const [name, entry] of before) {
            const file = tracked.get(name)
            if (!file) {
                continue
            }
            const hash = hashes.get(file) ?? entry.hash
            const {size, mtimeMs} = file
            const outgoing = {name: file.name, line: {path: name, ...entry}}
            const now = hash === entry.hash ? {...entry, size, mtimeMs} : markEdited(entry)
            const record = mainPath.get(entry.id) === name ? live.get(entry.id) : undefined
            const wanted = record?.content.hash
            const replaceable = hash === entry.hash || recorded.has(hash)
            if (record && (hash === wanted || (entry.hash === wanted && !replaceable))) {
                // The right content, or an unrecorded edit of it, which goes where the sample goes.
                const next = hash === wanted ? {id: entry.id, hash, size, mtimeMs} : now
                done.add(record.id)
                if (record.path === name) {
                    entries.set(name, next)
                } else {
                    const to = targetOf(record.path)
                    moves.push({file: {...outgoing, to}, entry: next, to, wanted: record.content.hash})
                }
            } else if (replaceable) {
                removals.push({file: {...outgoing, to: null}, entry: now})
            } else {
                entries.set(name, now)
                kept.add(name)
                staying.add(pathKey(name))
                if (record?.path === name) {
                    done.add(record.id)
                }
            }
        }
        const adds = [...live.values()].filter(({id}) => !done.has(id))
            .map(record => ({record, to: targetOf(record.path)}))
        return {entries, kept, staying, moves, removals, adds}
    }

    async function makePlan(records: Iterable<SampleRecord>, before: ReadonlyMap<LibraryPath, FolderEntry>,
        recorded: ReadonlySet<ContentHash>): Promise<Plan> {
        const listing = await listFolder(folder)
        const tracked = locate(listing.files, before.keys())
        const plan = await classify(records, before, recorded, listing, tracked)
        const {entries, kept, staying, moves, adds} = plan
        if (moves.length + adds.length === 0) {
            return plan
        }

        const trackedKeys = new Set([...tracked.keys()].map(pathKey))
        const ours = new Set(tracked.values())
        const unknown = locate(listing.files.filter(file => !ours.has(file)), [...moves, ...adds].map(({to}) => to.path))
        const inTheWay = [...unknown].filter(([name, file]) => file.path === name || !trackedKeys.has(pathKey(name)))
        const found = await hashDiskFiles(folder, inTheWay.map(([, file]) => file))
        const occupant = new Map(inTheWay.map(([name, file], index) => [name, {file, hash: found[index]}]))
        const isObstructed = obstacles(listing, trackedKeys)

        /** Whether a target is free. An unknown file that already is what belongs there is taken over. */
        async function fateOf(to: Target, id: SampleId, wanted: ContentHash): Promise<'free' | 'adopted' | 'blocked'> {
            const other = occupant.get(to.path)
            if (other?.hash === wanted) {
                const {size, mtimeMs} = other.file
                entries.set(to.path, {id, hash: wanted, size, mtimeMs})
                return 'adopted'
            }
            return other || await isObstructed(to) ? 'blocked' : 'free'
        }

        const removals = [...plan.removals]
        const freeMoves: Move[] = []
        const moveFates = await mapLimited(moves, FILES_AT_ONCE, move => fateOf(move.to, move.entry.id, move.wanted))
        moves.forEach((move, index) => {
            const {file, entry, to, wanted} = move
            if (moveFates[index] === 'free') {
                freeMoves.push(move)
            } else if (moveFates[index] === 'adopted' && !isEdited(entry) && entry.hash === wanted) {
                removals.push({file: {...file, to: null}, entry})
            } else {
                entries.set(file.line.path, entry)
                staying.add(pathKey(file.line.path))
                kept.add(moveFates[index] === 'adopted' ? file.line.path : to.path)
            }
        })
        const addFates = await mapLimited(adds, FILES_AT_ONCE,
            ({to, record}) => fateOf(to, record.id, record.content.hash))
        adds.filter((_, index) => addFates[index] === 'blocked').forEach(({to}) => kept.add(to.path))
        const freeAdds = adds.filter((_, index) => addFates[index] === 'free')

        const settled = settleBlocked(freeMoves, freeAdds, staying)
        settled.blockedMoves.forEach(({file, entry}) => entries.set(file.line.path, entry))
        settled.blockedPaths.forEach(name => kept.add(name))
        return {entries, kept, staying, moves: settled.moves, removals, adds: settled.adds}
    }

    /** Copies the content out of the store, before anything in the folder is touched. */
    async function stage(adds: readonly Add[], work: string): Promise<Staged[]> {
        const hashes = [...new Set(adds.map(({record}) => record.content.hash))]
        const present = await mapLimited(hashes, FILES_AT_ONCE, hash => store.has(hash))
        const lacking = hashes.filter((_, index) => !present[index])
        if (lacking.length > 0) {
            const paths = adds.filter(({record}) => lacking.includes(record.content.hash)).map(({to}) => to.path)
            throw new ManagerError('MISSING_CONTENT', `The store lacks the content of ${paths.length} samples, `
                + `such as ${JSON.stringify(paths[0])}. The sample folder was left as it was`, paths)
        }
        const copies = adds.map((add, index) => ({...add, file: path.join(work, 'files', `${index}`)}))
        await cloner.clone(copies.map(({record, file}) => ({from: store.pathOf(record.content.hash), to: file})),
            path.join(work, 'cloning'))
        return mapLimited(copies, FILES_AT_ONCE, async copy => {
            const {file, record: {id, content}} = copy
            await chmod(file, 0o644)
            if (!cloner.sharesBlocks) {
                // Shared blocks were flushed when they were stored.
                await flushFile(file)
            }
            const {size, mtimeMs} = await lstat(file)
            if (size !== content.size) {
                throw new ManagerError('MISSING_CONTENT', `The stored copy of ${content.hash} is damaged: it has `
                    + `${size} bytes instead of ${content.size}`, [content.hash])
            }
            onStep('staged')
            return {...copy, entry: {id, hash: content.hash, size, mtimeMs}}
        })
    }

    /** Carries out the plan and returns how many files were written and removed. */
    async function carryOut(plan: Plan, staged: readonly Staged[], current: Aside | null, writer: FolderWriter,
        recorded: ReadonlySet<ContentHash>): Promise<{written: number; removed: number}> {
        const {entries, kept, staying, moves, removals} = plan
        const back: number[] = []
        let removed = 0
        let written = 0
        const asideFile = (index: number): string => path.join(current?.dir ?? aside, `${index}`)

        async function putBack(index: number, file: AsideFile, entry: FolderEntry): Promise<void> {
            const outcome = await writer.giveBack(asideFile(index), file)
            if (outcome === true) {
                entries.set(file.line.path, entry)
            } else if (outcome !== null) {
                kept.add(outcome)
            }
            back.push(index)
        }

        const all = [...moves, ...removals]
        for (const [index, {file}] of all.entries()) {
            await rename(path.join(folder, file.name), asideFile(index))
            writer.left(file.name)
            onStep('moved')
        }

        const addAt = new Map(staged.map(add => [add.to.path, add]))
        for (const [offset, {file, entry}] of removals.entries()) {
            const index = moves.length + offset
            const {line} = file
            const {size, mtimeMs} = await lstat(asideFile(index))
            const {hash} = await hashFile(asideFile(index))
            const add = addAt.get(line.path)
            if (add?.record.content.hash === hash) {
                // It already is what the journal wants here.
                addAt.delete(line.path)
                await putBack(index, file, {id: add.record.id, hash, size, mtimeMs})
            } else if ((hash === line.hash || recorded.has(hash)) && await store.has(hash)) {
                await unlink(asideFile(index))
                removed++
            } else {
                staying.add(pathKey(line.path))
                kept.add(line.path)
                await putBack(index, file, hash === line.hash ? entry : markEdited(line))
            }
            onStep('removed')
        }
        const {blockedMoves, blockedPaths, ...free} = settleBlocked(moves, [...addAt.values()], staying)
        blockedPaths.forEach(name => kept.add(name))
        for (const move of blockedMoves) {
            await putBack(moves.indexOf(move), move.file, move.entry)
            onStep('removed')
        }

        if (current) {
            await settle(current.dir, back)
            // Before placing: a file may take the place of a folder, or a folder's name change its letter case.
            const needed = new Set([...free.moves, ...free.adds].flatMap(({to}) => foldersAbove(to.name)))
            await writer.removeEmpty(current.manifest.emptied, needed)
        }

        const freeMoves = new Set(free.moves)
        for (const [index, move] of moves.entries()) {
            if (!freeMoves.has(move)) {
                continue
            }
            if (await writer.place(asideFile(index), move.to.name)) {
                entries.set(move.to.path, move.entry)
            } else if (current) {
                kept.add(move.to.path)
                await settle(current.dir, [...back, index])
                await putBack(index, move.file, move.entry)
            }
            onStep('placed')
        }
        for (const {file, to, entry} of free.adds) {
            if (await writer.place(file, to.name)) {
                entries.set(to.path, entry)
                written++
            } else {
                kept.add(to.path)
            }
            onStep('placed')
        }
        if (current) {
            await writer.removeEmpty(current.manifest.emptied, new Set())
        }
        await writer.flush()
        return {written, removed}
    }

    /** What an interrupted projection left there. The store has its own folders in staging. */
    async function clearStaging(): Promise<void> {
        await mkdir(staging, {recursive: true})
        for (const name of (await readdir(staging)).filter(name => name.startsWith(STAGING_PREFIX))) {
            await rm(path.join(staging, name), {recursive: true})
        }
    }

    async function project(head: ChangeId, records: Iterable<SampleRecord>, state: FolderState,
        recorded: ReadonlySet<ContentHash> = new Set()): Promise<Projection> {
        await requireFolder(folder)
        await clearStaging()
        const writer = createFolderWriter(folder, store)
        const last = await openAside(aside)
        const unfinished = last && !await isSaved(last, state) ? last : null
        if (last && !unfinished) {
            await discardAside(last.dir)
        }
        const {entries: before, kept: beside} = unfinished
            ? await recover(unfinished, state, writer, onStep)
            : {entries: state.entries, kept: []}
        const plan = await makePlan(records, before, recorded)
        beside.forEach(name => plan.kept.add(name))

        const work = path.join(staging, `${STAGING_PREFIX}${randomUUID()}`)
        const results: {written: number; removed: number}[] = []
        await thenCleanUp(async () => {
            const staged = await stage(plan.adds, work)
            const files = [...plan.moves, ...plan.removals].map(({file}) => file)
            let current: Aside | null = null
            if (files.length > 0 || unfinished) {
                current = await createAside(aside, {
                    version: 1, head, givenState: identify(state), recovered: difference(state.entries, before),
                    replaces: unfinished && path.basename(unfinished.dir), files,
                    emptied: [...new Set([...files.map(({name}) => path.dirname(name)).filter(name => name !== '.'),
                        ...unfinished?.manifest.emptied ?? []])],
                })
            }
            if (unfinished) {
                await discardAside(unfinished.dir)
            }
            results.push(await carryOut(plan, staged, current, writer, recorded))
        }, () => rm(work, {recursive: true, force: true}))
        return {state: {applied: head, entries: plan.entries}, ...results[0], kept: [...plan.kept]}
    }

    return {project}
}
