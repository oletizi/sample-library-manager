import {randomUUID} from "node:crypto"
import {chmod, lstat, rm, stat, unlink} from "node:fs/promises"
import path from "node:path"
import {BlobStore} from "@/manager/blob-store"
import {cloneContents} from "@/manager/clone-contents"
import {ManagerError} from "@/manager/errors"
import {FileCloner} from "@/manager/file-cloner"
import {errorCode, flushPath, mapLimited, thenCleanUp} from "@/manager/files"
import {FolderState, markEdited, StateLine} from "@/manager/folder-state"
import {createFolderWriter, foldersAbove, FolderWriter} from "@/manager/folder-writer"
import {pathKey} from "@/manager/paths"
import {
    addedFile, Aside, asideFile, beginAside, changesBetween, discardAside, flushAdded, flushTaken, identify, isSaved, makeAsideFolder, Note, openAside,
} from "@/manager/projection-manifest"
import {Add, makePlan, Move, Outgoing, Plan, settleBlocked, Target} from "@/manager/projection-planner"
import {describeFolder, giveBack, recover, StepListener, StoredCheck} from "@/manager/projection-recovery"
import {NOTHING_RECORDED, RecordedFiles} from "@/manager/recorded-files"
import {ChangeId, ContentHash, LibraryPath, SampleRecord} from "@/manager/types"
import {hashIfReadable} from "@/manager/unreadable"

export type {StepListener} from "@/manager/projection-recovery"

export interface Projection {
    /** One entry for each file the tool stands behind. The caller saves it. */
    readonly state: FolderState
    /** Files written from the store. */
    readonly written: number
    /** The paths that they were written to. */
    readonly placed: readonly LibraryPath[]
    readonly removed: number
    /**
     * Paths that do not hold what the journal wants, because of an unrecorded edit, an unknown file, something
     * else in the way, or a damaged stored copy; files that had to be put beside their path; and files and
     * emptied folders that the system does not allow to be moved or removed. The next projection tries those
     * files again.
     */
    readonly kept: readonly LibraryPath[]
    /** Paths whose content the store lacks. They are left as they are, and are placed once it is back. */
    readonly missing: readonly LibraryPath[]
}

export interface Projector {
    /**
     * Makes the sample folder hold the live records. A file whose content is neither what the state says nor
     * what `recorded` says was just recorded from that very file is never replaced or removed. If this is
     * interrupted or throws, running it again with the same saved state finishes the work. The caller must
     * hold the library's lock. `sound` is stored audio that was read or stored for this very change; any other is
     * read before it is placed.
     */
    project(head: ChangeId, records: Iterable<SampleRecord>, state: FolderState,
        recorded?: RecordedFiles, sound?: ReadonlySet<ContentHash>): Promise<Projection>
}

/** An added file, ready to be placed. */
interface Staged {
    readonly file: string
    readonly to: Target
    readonly line: StateLine
}

/** A file waiting in aside to go to a new path. */
interface Traveller extends Move {
    readonly index: number
}

type Counts = Pick<Projection, 'placed' | 'removed'>

const FILES_AT_ONCE = 8

/** Asks the store about each content once, since it reads the whole stored copy. */
export function checkOnce(store: BlobStore): StoredCheck {
    const answers = new Map<ContentHash, Promise<boolean>>()
    return hash => {
        const answer = answers.get(hash) ?? store.verify(hash)
        answers.set(hash, answer)
        return answer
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

export function createProjector(deps: {
    folder: string; aside: string; staging: string; store: BlobStore; cloner: FileCloner; onStep?: StepListener
}): Projector {
    const {folder, aside, staging, store, cloner} = deps
    const onStep: StepListener = deps.onStep ?? (() => undefined)

    /** Copies the content out of the store into the projection's folder, before the sample folder is touched. */
    async function stage(adds: readonly Add[], dir: string, cloning: string): Promise<Staged[]> {
        const copies = adds.map((add, index) => ({...add, file: addedFile(dir, index)}))
        await cloneContents(cloner, store,
            copies.map(({file, record}) => ({hash: record.content.hash, to: file})), cloning)
        return mapLimited(copies, FILES_AT_ONCE, async copy => {
            const {file, to, record: {id, content}} = copy
            await chmod(file, 0o644)
            if (!cloner.sharesBlocks) {
                // Shared blocks were flushed when they were stored.
                await flushPath(file)
            }
            const {size, mtimeMs} = await lstat(file)
            if (size !== content.size) {
                throw new ManagerError('MISSING_CONTENT', `The stored copy of ${content.hash} is damaged: it has `
                    + `${size} bytes instead of ${content.size}`, [content.hash])
            }
            onStep('staged')
            return {file, to, line: {path: to.path, id, hash: content.hash, size, mtimeMs}}
        })
    }

    /** Carries out the plan and returns which files were written, and how many removed. */
    async function carryOut(current: Aside, {moves, removals, kept, staying}: Plan, staged: readonly Staged[],
        writer: FolderWriter, isStored: StoredCheck): Promise<Counts> {
        const {dir, manifest: {files, emptied}} = current
        /** So that after a power cut no note is on the disk without the moves made before it. */
        const flushMoves = async (): Promise<void> => {
            await writer.flush()
            await flushTaken(dir, files.length)
        }
        let removed = 0
        const placed: LibraryPath[] = []
        const back = (index: number, {file: {name, line}, entry}: Outgoing): Note =>
            ({index, goes: 'back', name, line: {...entry, path: line.path}})
        const addAt = new Map(staged.map(add => [add.line.path, add]))
        const addOf = new Map(staged.map(add => [add.line.id, add]))
        const dropAdd = ({line}: Staged): void => {
            addAt.delete(line.path)
            addOf.delete(line.id)
        }
        /** Its sample keeps this file where it is, so new content for the sample has to wait. */
        const keepInPlace = ({path: name, id}: StateLine): void => {
            staying.add(pathKey(name))
            kept.add(name)
            const own = addOf.get(id)
            if (own) {
                dropAdd(own)
                kept.add(own.to.path)
            }
        }
        const outgoing: readonly Outgoing[] = [...moves, ...removals]
        /** The indexes of files that the system does not allow to be taken. They never leave their place. */
        const immovable = new Set<number>()
        for (const [index, {name}] of files.entries()) {
            if (!await writer.take(name, asideFile(dir, index))) {
                immovable.add(index)
            }
            onStep('moved')
        }
        for (const index of immovable) {
            keepInPlace(outgoing[index].file.line)
            if (index < moves.length) {
                kept.add(moves[index].to.path)
            }
        }

        await flushMoves()
        // Before the phase: from then on, a file that is neither here nor in a note counts as removed.
        await current.note(...[...immovable].map(index => back(index, outgoing[index])), {phase: 'removing'})
        const travellers: Traveller[] = moves.map((move, index) => ({...move, index}))
            .filter(({index}) => !immovable.has(index))
        for (const [offset, {file, entry}] of removals.entries()) {
            const index = moves.length + offset
            if (immovable.has(index)) {
                continue
            }
            const {name, line} = file
            const {size, mtimeMs} = await lstat(asideFile(dir, index))
            const hash = await hashIfReadable(asideFile(dir, index))
            if (hash === null) {
                // Nobody can tell what it holds, so it stays.
                keepInPlace(line)
                await current.note(back(index, {file, entry}))
                await giveBack(current, index, writer, isStored)
                onStep('removed')
                continue
            }
            const own = addOf.get(line.id)
            const here = addAt.get(line.path)
            const isWanted = own?.line.hash === hash
            if (!isWanted && here?.line.hash === hash) {
                // It already is what the journal wants here, for another sample.
                dropAdd(here)
                await current.note({index, goes: 'back', name, line: {...here.line, size, mtimeMs}})
                await giveBack(current, index, writer, isStored)
            } else if (!isWanted && hash === line.hash && await isStored(hash)) {
                await unlink(asideFile(dir, index))
                removed++
            } else {
                const now = isWanted ? {id: line.id, hash, size, mtimeMs} : hash === line.hash ? entry : markEdited(line)
                if (own) {
                    // It goes where its sample goes, and the new content waits.
                    dropAdd(own)
                    travellers.push({index, file, entry: now, to: own.to})
                    await current.note({index, goes: 'elsewhere', name: own.to.name, line: {...now, path: own.to.path}})
                    if (!isWanted) {
                        kept.add(own.to.path)
                    }
                } else {
                    staying.add(pathKey(line.path))
                    kept.add(line.path)
                    await current.note({index, goes: 'back', name, line: {...now, path: line.path}})
                    await giveBack(current, index, writer, isStored)
                }
            }
            onStep('removed')
        }
        const free = settleBlocked(travellers, [...addAt.values()], staying)
        free.blockedPaths.forEach(name => kept.add(name))
        if (free.blockedMoves.length > 0) {
            await current.note(...free.blockedMoves.map(move => back(move.index, move)))
        }
        for (const {index} of free.blockedMoves) {
            onStep(await giveBack(current, index, writer, isStored))
        }

        await flushMoves()
        await current.note({phase: 'placing'})
        // Before placing: a file may take the place of a folder, or a folder's name change its letter case.
        await writer.removeEmpty(emptied, new Set([...free.moves, ...free.adds].flatMap(({to}) => foldersAbove(to.name))))
        for (const traveller of free.moves) {
            const {index, to} = traveller
            if (!await writer.place(asideFile(dir, index), to.name)) {
                kept.add(to.path)
                await current.note(back(index, traveller))
                await giveBack(current, index, writer, isStored)
            }
            onStep('placed')
        }
        for (const {file, to} of free.adds) {
            if (await writer.place(file, to.name)) {
                placed.push(to.path)
            } else {
                kept.add(to.path)
            }
            onStep('placed')
        }
        (await writer.removeEmpty(emptied, new Set())).forEach(name => kept.add(name.normalize('NFC')))
        await flushMoves()
        return {placed, removed}
    }

    async function project(head: ChangeId, records: Iterable<SampleRecord>, state: FolderState,
        recorded: RecordedFiles = NOTHING_RECORDED, sound: ReadonlySet<ContentHash> = new Set()): Promise<Projection> {
        await requireFolder(folder)
        const writer = createFolderWriter(folder)
        const isStored = checkOnce(store)
        const last = await openAside(aside)
        const unfinished = last && !await isSaved(last, state) ? last : null
        if (last && !unfinished) {
            await discardAside(last.dir)
        }
        if (unfinished) {
            await recover(unfinished, writer, isStored, onStep)
            await writer.flush()
        }
        const before = unfinished ? await describeFolder(unfinished, state.entries) : {entries: state.entries, beside: []}
        // The notes of a projection to this head have it in their entries, and files may have moved since.
        const news = unfinished?.manifest.head === head ? NOTHING_RECORDED : recorded
        // A damaged copy in the folder would later pass for an edit of the owner's.
        const plan = await makePlan(folder, records, before.entries, news,
            async content => await store.holds(content) && (sound.has(content.hash) || isStored(content.hash)))
        const {moves, removals, adds, kept, missing} = plan
        const others = changesBetween(state.entries, plan.entries)
        const emptied = new Set([
            ...[...moves, ...removals].map(({file}) => path.dirname(file.name)).filter(name => name !== '.'),
            ...unfinished?.manifest.emptied ?? [],
        ])
        const result = (entries: FolderState['entries'], beside: readonly LibraryPath[], counts: Counts): Projection =>
            ({state: {applied: head, entries}, ...counts, written: counts.placed.length, kept: [...new Set([...kept, ...beside])],
                missing: [...missing]})

        const isIdle = moves.length + removals.length + adds.length === 0
        if (isIdle && (!unfinished || others.gone.length + others.set.length + before.beside.length === 0)) {
            if (unfinished) {
                (await writer.removeEmpty(emptied, new Set())).forEach(name => kept.add(name.normalize('NFC')))
                await writer.flush()
                await discardAside(unfinished.dir)
            }
            return result(plan.entries, before.beside, {placed: [], removed: 0})
        }

        const dir = await makeAsideFolder(aside)
        const cloning = path.join(staging, `project-${randomUUID()}`)
        const staged: Staged[] = []
        await thenCleanUp(async () => {
            try {
                (await stage(adds, dir, cloning)).forEach(add => staged.push(add))
            } catch (e) {
                // Nothing has begun. If this fails too, the next projection does it.
                await discardAside(dir).catch(() => undefined)
                throw e
            }
        }, () => rm(cloning, {recursive: true, force: true}))
        if (staged.length > 0) {
            await flushAdded(dir, staged.length)
        }
        const current = await beginAside(dir, {
            version: 2, head, givenState: identify(state), others,
            files: [
                ...moves.map(({file, entry, to}) => ({...file, to: {name: to.name, line: {...entry, path: to.path}}})),
                ...removals.map(({file}) => ({...file, to: null})),
            ],
            adds: staged.map(({to, line}) => ({name: to.name, line})),
            beside: before.beside, emptied: [...emptied],
            replaces: unfinished && path.basename(unfinished.dir),
        })
        if (unfinished) {
            await discardAside(unfinished.dir)
        }
        const counts = await carryOut(current, plan, staged, writer, isStored)
        const {entries, beside, released} = await describeFolder(current, state.entries)
        return result(entries, [...beside, ...released], counts)
    }

    return {project}
}
