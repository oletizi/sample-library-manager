import {lstat} from "node:fs/promises"
import path from "node:path"
import {canHold} from "@/manager/disk-names"
import {errorCode, mapLimited} from "@/manager/files"
import {DiskFile, FolderListing, hashDiskFiles, listFolder, locate, looksUnchanged} from "@/manager/folder-scanner"
import {asFound, FolderEntry, isEdited, markEdited} from "@/manager/folder-state"
import {foldersAbove} from "@/manager/folder-writer"
import {pathKey} from "@/manager/paths"
import {Placement} from "@/manager/projection-manifest"
import {RecordedFiles} from "@/manager/recorded-files"
import {followedIn} from "@/manager/skipped-files"
import {Content, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {asUnreadable, findUnreadable, hiddenBy} from "@/manager/unreadable"

export interface Target {
    readonly path: LibraryPath
    /** The name on disk: an existing folder keeps the Unicode form it has there. */
    readonly name: string
}

/** A sample whose content has to come from the store. */
export interface Add {
    readonly record: SampleRecord
    readonly to: Target
}

/** A file to take out of the folder, to its new path or to be removed. */
export interface Outgoing {
    /** Where it is now, with the entry it has had. */
    readonly file: Placement
    /** The entry for it from now on, at its new path or, if it has to stay, at its old one. */
    readonly entry: FolderEntry
}

export interface Move extends Outgoing {
    readonly to: Target
}

/** What a projection does. `kept` and `staying` grow as it goes on. */
export interface Plan {
    /** Entries of the files that stay where they are. Those whose file is missing have none. */
    readonly entries: Map<LibraryPath, FolderEntry>
    readonly kept: Set<LibraryPath>
    /** Paths whose content the store lacks. An older version stays with its sample. */
    readonly missing: ReadonlySet<LibraryPath>
    /** Keys of paths where a file stays although the journal has it elsewhere, or not at all. */
    readonly staying: Set<string>
    readonly moves: readonly Move[]
    readonly removals: readonly Outgoing[]
    readonly adds: readonly Add[]
}

const FILES_AT_ONCE = 8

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
export function settleBlocked<M extends {readonly file: Placement; readonly to: Target}, A extends {readonly to: Target}>(
    moves: readonly M[], adds: readonly A[], staying: Set<string>): {
    moves: M[]; adds: A[]; blockedMoves: M[]; blockedPaths: LibraryPath[]
} {
    let free = [...moves]
    const blockedMoves: M[] = []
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

/** Gives a path the name it should have on disk, in the Unicode form of the folders that exist already. */
export function diskNames(folders: readonly string[]): (to: LibraryPath) => Target {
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

/** Finds what is in the way of targets that no file of ours is leaving. */
function obstacles(folder: string, listing: FolderListing, trackedKeys: ReadonlySet<string>): (to: Target) => Promise<boolean> {
    const unsupported = new Set(listing.unsupported.map(name => name.normalize('NFC')))
    const isHidden = hiddenBy(listing.unreadable)
    const kinds = new Map<string, Promise<'folder' | 'file' | 'other' | 'none'>>()

    async function look(name: string): Promise<'folder' | 'file' | 'other' | 'none'> {
        try {
            const found = await lstat(path.join(folder, name))
            return found.isDirectory() ? 'folder' : found.isFile() ? 'file' : 'other'
        } catch (e) {
            if (errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR') {
                return 'none'
            }
            if (asUnreadable(e, name, 'file')) {
                return 'other'
            }
            throw e
        }
    }

    return async to => {
        if (isHidden(to.path) || !await canHold(folder, to.name)) {
            return true
        }
        if ([to.path, ...foldersAbove(to.path)].some(name => unsupported.has(name))) {
            return true
        }
        // The disk itself is asked too: it may treat names as equal that differ in letter case. Placing would
        // refuse as well, but only after files had been moved out and back.
        // From the top, because nothing can be asked about names below a link.
        for (const name of foldersAbove(to.name).reverse()) {
            const kind = kinds.get(name) ?? look(name)
            kinds.set(name, kind)
            if (await kind === 'none') {
                return false
            }
            if (await kind !== 'folder') {
                return await kind === 'other' || !trackedKeys.has(pathKey(name))
            }
        }
        return await look(to.name) === 'other'
    }
}

/** Whether the store has a content to place. */
export type HeldCheck = (content: Content) => Promise<boolean>

/**
 * Decides about every file in the state, from its content where the size or time has changed. One that cannot be read, or
 * that is in a folder that cannot, may hold an edit: it stays as it is, and so does its entry, and its sample waits.
 */
async function classify(folder: string, records: Iterable<SampleRecord>, before: ReadonlyMap<LibraryPath, FolderEntry>,
    recorded: RecordedFiles, listing: FolderListing,
    tracked: ReadonlyMap<LibraryPath, DiskFile>, isHeld: HeldCheck):
    Promise<Plan & {readonly lacking: ReadonlySet<ContentHash>}> {
    const live = new Map<SampleId, SampleRecord>()
    for (const record of records) {
        if (!record.deleted) {
            live.set(record.id, record)
        }
    }
    const isHidden = hiddenBy(listing.unreadable)
    /** The files that may be there though they were not seen. */
    const hidden = [...before.keys()].filter(name => !tracked.has(name) && isHidden(name))
    /** A sample can have a second file, an edit that was kept. The one at the sample's path counts. */
    const mainPath = new Map<SampleId, LibraryPath>()
    for (const name of [...tracked.keys(), ...hidden]) {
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
    const hashes = new Map<DiskFile, ContentHash>()
    const unread = new Set<DiskFile>()
    doubtful.forEach((file, index) => {
        const hash = read[index]
        if (hash === null) {
            unread.add(file)
        } else {
            hashes.set(file, hash)
        }
    })
    // A file that is to be moved, replaced or removed is asked about even if it looks unchanged: an edit can keep the size
    // and time. The others stay as they are in any case.
    const leaving = [...tracked].filter(([name, file]) => {
        const entry = before.get(name)
        const own = entry && mainPath.get(entry.id) === name ? live.get(entry.id) : undefined
        return entry && looksUnchanged(file, entry) && (own?.path !== name || own.content.hash !== entry.hash)
    }).map(([, file]) => file)
    const shut = new Set((await findUnreadable(folder, leaving.map(file => file.name))).map(each => each.path))
    leaving.filter(file => shut.has(file.path)).forEach(file => unread.add(file))
    const unjudged = new Set([...hidden, ...[...tracked].filter(([, file]) => unread.has(file)).map(([name]) => name)])

    /** The sample without a file whose content the journal wants at this path, if this is that content. */
    const wantedAt = new Map<LibraryPath, SampleRecord>()
    if (doubtful.length > 0) {
        for (const record of live.values()) {
            if (!mainPath.has(record.id)) {
                wantedAt.set(record.path, record)
            }
        }
    }

    /** The contents that would have to come from the store, but are not there. */
    const needed = [...live.values()].filter(({id, content}) => {
        const name = mainPath.get(id)
        const file = name === undefined ? undefined : tracked.get(name)
        const entry = name === undefined ? undefined : before.get(name)
        return !file || !entry || (hashes.get(file) ?? entry.hash) !== content.hash
    }).map(record => record.content)
    const held = await mapLimited(needed, FILES_AT_ONCE, isHeld)
    const lacking = new Set(needed.filter((_, index) => !held[index]).map(({hash}) => hash))

    const targetOf = diskNames(listing.folders)
    const missing = new Set<LibraryPath>()
    const entries = new Map<LibraryPath, FolderEntry>()
    const kept = new Set<LibraryPath>()
    const staying = new Set<string>()
    const moves: Move[] = []
    const removals: Outgoing[] = []
    const done = new Set<SampleId>()

    for (const [name, last] of before) {
        if (unjudged.has(name)) {
            const own = mainPath.get(last.id) === name ? live.get(last.id) : undefined
            entries.set(name, last)
            staying.add(pathKey(name))
            if (own) {
                done.add(own.id)
            }
            if (own?.path !== name || own.content.hash !== last.hash) {
                kept.add(own?.path ?? name)
            }
            continue
        }
        const file = tracked.get(name)
        if (!file) {
            continue
        }
        const hash = hashes.get(file) ?? last.hash
        const {size, mtimeMs} = file
        // A file whose edit has been recorded is no longer edited, and its entry says so from here on.
        const entry = hash !== last.hash && recorded.get(file.path) === hash ? {id: last.id, hash, size, mtimeMs} : last
        const outgoing = {name: file.name, line: {path: name, ...entry}}
        const now = hash === entry.hash ? asFound(entry, file) : markEdited(entry)
        const record = mainPath.get(entry.id) === name ? live.get(entry.id) : undefined
        const wanted = record?.content.hash
        const replaceable = hash === entry.hash
        const other = wantedAt.get(name)
        if (hash !== last.hash && hash !== wanted && other?.content.hash === hash) {
            done.add(other.id)
            entries.set(name, {id: other.id, hash, size, mtimeMs})
        } else if (record && (hash === wanted || !replaceable || lacking.has(record.content.hash))) {
            // The right content, or an unrecorded edit, which goes where its sample goes. New content waits.
            // So does what is recorded already if there is no new content to put in its place.
            if (hash !== wanted && replaceable) {
                missing.add(record.path)
            } else if (hash !== wanted && entry.hash !== wanted) {
                kept.add(record.path)
            }
            const next = hash === wanted ? {id: entry.id, hash, size, mtimeMs} : now
            done.add(record.id)
            if (record.path === name) {
                entries.set(name, next)
            } else {
                moves.push({file: outgoing, entry: next, to: targetOf(record.path)})
            }
        } else if (replaceable) {
            removals.push({file: outgoing, entry: now})
        } else {
            entries.set(name, now)
            kept.add(name)
            staying.add(pathKey(name))
        }
    }
    const adds = [...live.values()].filter(({id}) => !done.has(id))
        .map(record => ({record, to: targetOf(record.path)}))
    return {entries, kept, missing, staying, moves, removals, adds, lacking}
}

/**
 * Compares the folder with the live records and decides what to do. Changes nothing on the disk. What the
 * store lacks is left out and reported as missing.
 */
export async function makePlan(folder: string, records: Iterable<SampleRecord>, before: ReadonlyMap<LibraryPath, FolderEntry>,
    recorded: RecordedFiles, isHeld: HeldCheck): Promise<Plan> {
    const all = [...records]
    // Also where a sample is to go: a file that is there is the owner's, whatever its name.
    const listing = await listFolder(folder, followedIn(before, all))
    const tracked = locate(listing.files, before.keys())
    const plan = await classify(folder, all, before, recorded, listing, tracked, isHeld)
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
    const isObstructed = obstacles(folder, listing, trackedKeys)

    /** Whether a target is free. An unknown file that already is what belongs there is taken over. */
    async function fateOf(to: Target, {id, hash}: {id: SampleId; hash: ContentHash | null}):
        Promise<'free' | 'adopted' | 'blocked'> {
        const other = occupant.get(to.path)
        if (other && hash !== null && other.hash === hash) {
            const {size, mtimeMs} = other.file
            entries.set(to.path, {id, hash, size, mtimeMs})
            return 'adopted'
        }
        return other || await isObstructed(to) ? 'blocked' : 'free'
    }

    const removals = [...plan.removals]
    const freeMoves: Move[] = []
    const moveFates = await mapLimited(moves, FILES_AT_ONCE, ({to, entry}) =>
        // Not for an edited file, which has to stay the only one of its sample.
        fateOf(to, {id: entry.id, hash: isEdited(entry) ? null : entry.hash}))
    moves.forEach((move, index) => {
        const {file, entry, to} = move
        if (moveFates[index] === 'free') {
            freeMoves.push(move)
        } else if (moveFates[index] === 'adopted') {
            removals.push({file, entry})
        } else {
            entries.set(file.line.path, entry)
            staying.add(pathKey(file.line.path))
            kept.add(to.path)
        }
    })
    const addFates = await mapLimited(adds, FILES_AT_ONCE,
        ({to, record}) => fateOf(to, {id: record.id, hash: record.content.hash}))
    adds.filter((_, index) => addFates[index] === 'blocked').forEach(({to}) => kept.add(to.path))
    const free = adds.filter((_, index) => addFates[index] === 'free')
    const isLacking = ({record}: Add): boolean => plan.lacking.has(record.content.hash)
    const freeAdds = free.filter(add => !isLacking(add))
    const missing = new Set([...plan.missing, ...free.filter(isLacking).map(({to}) => to.path)])

    const settled = settleBlocked(freeMoves, freeAdds, staying)
    settled.blockedMoves.forEach(({file, entry}) => entries.set(file.line.path, entry))
    settled.blockedPaths.forEach(name => kept.add(name))
    return {entries, kept, missing, staying, moves: settled.moves, removals, adds: settled.adds}
}
