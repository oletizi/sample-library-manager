import {randomUUID} from "node:crypto"
import {chmod, lstat, mkdir, readdir, rename, rm, stat, unlink} from "node:fs/promises"
import path from "node:path"
import {BlobStore, hashFile} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {FileCloner} from "@/manager/file-cloner"
import {errorCode, flushFile, mapLimited, thenCleanUp} from "@/manager/files"
import {FolderEntry, FolderState, markEdited} from "@/manager/folder-state"
import {createFolderWriter, foldersAbove, FolderWriter} from "@/manager/folder-writer"
import {pathKey} from "@/manager/paths"
import {
    Aside, AsideFile, createAside, discardAside, identify, isSaved, Manifest, openAside, recover, settle, StepListener,
} from "@/manager/projection-manifest"
import {Add, makePlan, Plan, settleBlocked} from "@/manager/projection-planner"
import {ChangeId, ContentHash, LibraryPath, SampleRecord} from "@/manager/types"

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

interface Staged extends Add {
    readonly file: string
    readonly entry: FolderEntry
}

const FILES_AT_ONCE = 8
const STAGING_PREFIX = 'project-'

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

export function createProjector(deps: {
    folder: string; aside: string; staging: string; store: BlobStore; cloner: FileCloner; onStep?: StepListener
}): Projector {
    const {folder, aside, staging, store, cloner} = deps
    const onStep: StepListener = deps.onStep ?? (() => undefined)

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
            const outcome = await writer.giveBack(asideFile(index), file.name, file.line.hash)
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
        const plan = await makePlan(folder, records, before, recorded)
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
