import {lstat, unlink} from "node:fs/promises"
import {hashFile} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {isDenied} from "@/manager/files"
import {FolderEntry} from "@/manager/folder-state"
import {FolderWriter} from "@/manager/folder-writer"
import {addedFile, addsIn, Aside, asideFile, filesIn} from "@/manager/projection-manifest"
import {ContentHash, LibraryPath, SampleId} from "@/manager/types"

/** Called after every single file operation of its phase; tests throw from it. */
export type StepListener = (step: 'staged' | 'moved' | 'removed' | 'placed') => void

/** Whether the store holds an intact copy of the content. */
export type StoredCheck = (hash: ContentHash) => Promise<boolean>

export interface FolderFacts {
    readonly entries: Map<LibraryPath, FolderEntry>
    /** Files that were put beside their path. */
    readonly beside: readonly LibraryPath[]
    /** Files that were taken over for a sample, but are unknown again since its own file is still at its old path. */
    readonly released: readonly LibraryPath[]
}

/**
 * What the sample folder holds, according to the plan, the notes, and which files are still in aside.
 * It can be asked only when no file taken out is in aside any more.
 */
export async function describeFolder(
    aside: Aside, given: ReadonlyMap<LibraryPath, FolderEntry>): Promise<FolderFacts> {
    const {dir, manifest: {files, adds, others, beside: earlier}, phase, verdicts, gone} = aside
    const entries = new Map(given)
    const beside = [...earlier]
    others.gone.forEach(name => entries.delete(name))
    others.set.forEach(({path: name, ...entry}) => entries.set(name, entry))
    const released: LibraryPath[] = []
    const stayed = new Map<SampleId, LibraryPath>()
    files.forEach((file, index) => {
        const verdict = verdicts.get(index)
        if (verdict?.goes === 'beside') {
            beside.push(verdict.name.normalize('NFC'))
        }
        const moved = phase === 'placing' ? file.to?.line : file.line
        const line = verdict ? 'line' in verdict ? verdict.line : undefined : gone.has(index) ? undefined : moved
        if (!line) {
            return
        }
        const {path: name, ...entry} = line
        entries.set(name, entry)
        // At its old path, whether it came back or never left.
        if (verdict ? verdict.goes === 'back' : phase !== 'placing') {
            stayed.set(entry.id, name)
        }
    })
    const waiting = await addsIn(dir)
    adds.forEach(({line: {path: name, ...entry}}, index) => {
        if (!waiting.has(index)) {
            entries.set(name, entry)
        }
    })
    if (stayed.size > 0) {
        for (const [name, {id}] of entries) {
            const own = stayed.get(id)
            if (own !== undefined && own !== name) {
                entries.delete(name)
                released.push(name)
            }
        }
    }
    return {entries, beside, released}
}

/** The hash of a file, or null if it may not be read. */
export async function hashIfAllowed(file: string): Promise<ContentHash | null> {
    try {
        return (await hashFile(file)).hash
    } catch (e) {
        if (isDenied(e)) {
            return null
        }
        throw e
    }
}

/**
 * Returns a file from aside to its old name. If that is taken or closed, the file is removed if it is unedited
 * and stored, or else placed beside. What will happen is noted first.
 */
export async function giveBack(
    aside: Aside, index: number, writer: FolderWriter, isStored: StoredCheck): Promise<'placed' | 'removed'> {
    const from = asideFile(aside.dir, index)
    const {name, line} = aside.manifest.files[index]
    if (await writer.place(from, name)) {
        return 'placed'
    }
    const hash = await hashIfAllowed(from)
    if (hash !== null && hash === line.hash && await isStored(hash)) {
        await aside.note({index, goes: 'nowhere'})
        await unlink(from)
        return 'removed'
    }
    for (;;) {
        const beside = await writer.freeNameBeside(name)
        await aside.note({index, goes: 'beside', name: beside})
        if (await writer.place(from, beside)) {
            return 'placed'
        }
    }
}

/** Whether a file has a second name, which only a placement cut short leaves. */
async function hasTwoNames(file: string): Promise<boolean> {
    return (await lstat(file)).nlink > 1
}

/** The files that are gone for good, if the projection was stopped while it removed files. */
function removedFrom({phase, manifest: {files}, verdicts}: Aside, here: ReadonlySet<number>): number[] {
    // While files are being taken, one that is not here has not been taken yet.
    return phase === 'taking' ? []
        : files.map((_, index) => index).filter(index => !here.has(index) && !verdicts.has(index))
}

/** An interrupted projection as `recover` will see it once it has begun, without writing that down. */
export async function foresee(aside: Aside): Promise<Aside> {
    if (aside.phase !== 'taking' && aside.phase !== 'removing') {
        return aside
    }
    return {
        ...aside, phase: 'returning', gone: new Set(removedFrom(aside, await filesIn(aside.dir))),
        verdicts: new Map([...aside.verdicts].filter(([, verdict]) => verdict.goes !== 'elsewhere')),
    }
}

/**
 * Empties the folder of an interrupted projection: files go where they were going if placing had begun,
 * or else back to where they were. Can itself be interrupted and run again. New files that had not been
 * placed are left, for the next plan to decide about.
 */
export async function recover(
    aside: Aside, writer: FolderWriter, isStored: StoredCheck, onStep: StepListener): Promise<void> {
    const {dir, manifest: {files, adds}, verdicts} = aside
    const here = await filesIn(dir)
    const waiting = await addsIn(dir)
    if ([...here].some(index => index >= files.length) || [...waiting].some(index => index >= adds.length)) {
        throw new ManagerError('BAD_RECORD', `${dir} holds files that its manifest does not list`, [dir])
    }
    if (aside.phase === 'taking' || aside.phase === 'removing') {
        await aside.note({phase: 'returning', gone: removedFrom(aside, here)})
    }
    for (const index of here) {
        const {name, to} = files[index]
        const verdict = verdicts.get(index)
        // One that was to go beside its path goes there only if that has begun: its path may be free by now.
        const isBeside = verdict?.goes === 'beside' && await hasTwoNames(asideFile(dir, index))
        const place = isBeside || verdict?.goes === 'elsewhere' ? verdict
            : !verdict && aside.phase === 'placing' ? to : null
        if (place && await writer.place(asideFile(dir, index), place.name)) {
            onStep('placed')
            continue
        }
        if (aside.phase === 'placing' && verdict?.goes !== 'back') {
            const {line} = files[index]
            const entry = to?.line ?? (verdict?.goes === 'elsewhere' ? verdict.line : line)
            await aside.note({index, goes: 'back', name, line: {...entry, path: line.path}})
        } else if (verdict?.goes === 'beside' || verdict?.goes === 'nowhere') {
            // Decided anew, from the start.
            await aside.note({index, goes: 'back', name, line: files[index].line})
        }
        onStep(await giveBack(aside, index, writer, isStored))
    }
    for (const index of waiting) {
        const file = addedFile(dir, index)
        if (await hasTwoNames(file)) {
            await writer.place(file, adds[index].name)
            onStep('placed')
        }
    }
}
