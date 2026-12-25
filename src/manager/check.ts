import path from "node:path"
import {BlobStore, ContentCondition, hashFile, isUnreadable} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {probeBlockSharing} from "@/manager/file-cloner"
import {errorCode, mapLimited} from "@/manager/files"
import {listFolder, locate, scanFolder} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {Journal} from "@/manager/git-journal"
import {Layout} from "@/manager/layout"
import {CommandRunner} from "@/manager/process"
import {ChangeId, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export interface CheckReport {
    /**
     * Nothing is missing or damaged, the journal has no problems, and copies still share their blocks if they
     * did when the library was made. Unrecorded edits do not count.
     */
    readonly ok: boolean
    /** Contents of any version in the history that the store lacks. */
    readonly missing: readonly ContentHash[]
    /** Contents whose stored copy does not match its name or cannot be read. */
    readonly damaged: readonly ContentHash[]
    /** Live samples whose current content is missing or damaged. */
    readonly affected: readonly LibraryPath[]
    /** Where the journal has problems, the other findings may be incomplete. */
    readonly journal: readonly string[]
    /** Samples whose file differs from what the tool wrote, or cannot be read. */
    readonly edited: readonly LibraryPath[]
    /** As measured now. */
    readonly sharesBlocks: boolean
}

export interface CheckDeps {
    readonly layout: Layout
    readonly journal: Journal
    readonly store: BlobStore
    readonly runner: CommandRunner
    /** Whether copies shared their blocks when the library was made. */
    readonly sharesBlocks: boolean
    /** What the tool last wrote to the folder, worked out without writing anything. */
    readonly readState: (head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>) => Promise<FolderState>
}

const FILES_AT_ONCE = 8

/** The hash of a file in the sample folder; '' if it is gone and null if it cannot be read. */
async function lookAt(file: string): Promise<string | null> {
    try {
        return (await hashFile(file)).hash
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return ''
        }
        if (isUnreadable(e)) {
            return null
        }
        throw e
    }
}

async function compare({layout: {folder}, journal, readState}: CheckDeps): Promise<LibraryPath[]> {
    const read = async () => {
        const head = await journal.head()
        const records = await journal.records(head)
        return {records, state: await readState(head, records)}
    }
    const {state} = await read()
    const {edited} = await scanFolder(folder, state,
        {rehashAll: true, hash: async file => await lookAt(file) ?? 'unreadable'})
    if (edited.length === 0) {
        return []
    }
    // Reading everything takes long, and the tool may have written some of these files meanwhile.
    const now = await read()
    const files = locate((await listFolder(folder)).files, now.state.entries.keys())
    const recorded = new Map([...now.records.values()].filter(record => !record.deleted)
        .map(record => [record.path, record.content.hash]))
    const differs = await mapLimited(edited, FILES_AT_ONCE, async ({path: name}) => {
        const entry = now.state.entries.get(name)
        const file = files.get(name)
        if (!entry || !file) {
            return false
        }
        const hash = await lookAt(path.join(folder, file.name))
        return hash === null || (hash !== '' && hash !== entry.hash && hash !== recorded.get(name))
    })
    return edited.filter((_, index) => differs[index]).map(edit => edit.path).sort()
}

/**
 * Verifies the journal, every content in the history and every file the tool wrote. Takes no lock, since it
 * can run for hours: it verifies what the history holds when it starts.
 */
export async function checkLibrary(deps: CheckDeps): Promise<CheckReport> {
    const {layout, journal, store, runner} = deps
    const problems = await journal.problems()
    /** What cannot be read in a journal with problems is left out of the report, which names those. */
    async function unlessReported<T>(work: () => Promise<T>, nothing: T): Promise<T> {
        try {
            return await work()
        } catch (e) {
            const isUnreadableJournal = e instanceof ManagerError
                && (e.code === 'BAD_RECORD' || e.code === 'COMMAND_FAILED')
            if (isUnreadableJournal && problems.length > 0) {
                return nothing
            }
            throw e
        }
    }

    const head = await journal.head()
    const contents = await unlessReported(async () => [...(await journal.contents()).keys()], [])
    const live = await unlessReported(
        async () => [...(await journal.records(head)).values()].filter(record => !record.deleted), [])

    const conditions = (hashes: readonly ContentHash[]): Promise<ContentCondition[]> =>
        mapLimited(hashes, FILES_AT_ONCE, hash => store.condition(hash))
    const first = await conditions(contents)
    const suspects = contents.filter((_, index) => first[index] !== 'sound')
    const edited = await unlessReported(() => compare(deps), [])
    const sharesBlocks = await probeBlockSharing(runner, layout.data)
    // Once more: a good copy may have come in meanwhile.
    const second = await conditions(suspects)

    const found = (condition: ContentCondition): ContentHash[] =>
        suspects.filter((_, index) => second[index] === condition).sort()
    const missing = found('missing')
    const damaged = found('damaged')
    const bad = new Set([...missing, ...damaged])
    return {
        ok: bad.size === 0 && problems.length === 0 && (sharesBlocks || !deps.sharesBlocks),
        missing, damaged, journal: problems, edited, sharesBlocks,
        affected: live.filter(record => bad.has(record.content.hash)).map(record => record.path).sort(),
    }
}
