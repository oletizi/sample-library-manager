import {lstat} from "node:fs/promises"
import path from "node:path"
import {errorCode, mapLimited} from "@/manager/files"
import {DiskFile, FolderListing, hashDiskFiles, listFolder, locate, looksUnchanged} from "@/manager/folder-scanner"
import {FolderEntry, isEdited, markEdited} from "@/manager/folder-state"
import {foldersAbove} from "@/manager/folder-writer"
import {pathKey} from "@/manager/paths"
import {AsideFile} from "@/manager/projection-manifest"
import {ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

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
    readonly file: AsideFile
    /** The entry for it from now on, at its new path or, if it has to stay, at its old one. */
    readonly entry: FolderEntry
}

export interface Move extends Outgoing {
    readonly to: Target
    readonly wanted: ContentHash
}

/** What a projection does. The parts that change as it goes on are changed in place. */
export interface Plan {
    /** Entries of the files that stay where they are. */
    readonly entries: Map<LibraryPath, FolderEntry>
    readonly kept: Set<LibraryPath>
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
export function settleBlocked<A extends Add>(moves: readonly Move[], adds: readonly A[], staying: Set<string>): {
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
        // The disk itself is asked too: it may treat names as equal that differ in letter case. Placing would
        // refuse as well, but only after files had been moved out and back.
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
async function classify(folder: string, records: Iterable<SampleRecord>, before: ReadonlyMap<LibraryPath, FolderEntry>,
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

/** Compares the folder with the live records and decides what to do. Changes nothing on the disk. */
export async function makePlan(folder: string, records: Iterable<SampleRecord>, before: ReadonlyMap<LibraryPath, FolderEntry>,
    recorded: ReadonlySet<ContentHash>): Promise<Plan> {
    const listing = await listFolder(folder)
    const tracked = locate(listing.files, before.keys())
    const plan = await classify(folder, records, before, recorded, listing, tracked)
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
