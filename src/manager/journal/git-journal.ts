import {randomUUID} from "node:crypto"
import {access} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {importStream, Machine, signature} from "@/manager/import-stream"
import {commitMessage} from "@/manager/journal/change-meta"
import {batchObjects, createGit, Git, runGit} from "@/manager/journal/git"
import {BRANCH, entriesOf, JournalReader} from "@/manager/journal/journal-reader"
import {CommandRunner} from "@/manager/process"
import {journalFile, parseRecord, serializeRecord} from "@/manager/record"
import {Change, ChangeId, ChangeMeta, ContentHash, RecordDelta, SampleId, SampleRecord} from "@/manager/types"

export interface Journal {
    head(): Promise<ChangeId>

    records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>>

    /** Records every given record as one change, or nothing. */
    commit(expectedHead: ChangeId, meta: ChangeMeta, records: Iterable<SampleRecord>): Promise<ChangeId>

    /** Newest first. */
    changes(): Promise<readonly Change[]>

    deltas(change: ChangeId): Promise<readonly RecordDelta[]>

    /** Every content in any version, with its size. */
    contents(): Promise<ReadonlyMap<ContentHash, number>>

    /** What git fsck finds, hook files, and anything in the history that cannot be read. */
    problems(): Promise<readonly string[]>
}

const FORMAT = '1\n'
const NO_COMMIT = '0'.repeat(40)

function* recordFiles(records: Iterable<SampleRecord>): Generator<readonly [string, string]> {
    const seen = new Set<SampleId>()
    for (const record of records) {
        const text = serializeRecord(record)
        parseRecord(record.id, text)
        if (seen.has(record.id)) {
            throw new ManagerError('BAD_RECORD', `Two records have the id ${record.id}`, [record.id])
        }
        seen.add(record.id)
        yield [journalFile(record.id), text]
    }
}

/** A journal kept in a bare git repository: one file per record and one commit per change. */
export class GitJournal implements Journal {
    private readonly git: Git
    private readonly reader: JournalReader

    constructor(runner: CommandRunner, dir: string,
                private readonly machine: Machine, private readonly now: () => Date) {
        this.git = createGit(runner, dir)
        this.reader = new JournalReader(this.git, dir)
    }

    head(): Promise<ChangeId> {
        return this.reader.head()
    }

    records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        return this.reader.records(at)
    }

    changes(): Promise<readonly Change[]> {
        return this.reader.changes()
    }

    deltas(change: ChangeId): Promise<readonly RecordDelta[]> {
        return this.reader.deltas(change)
    }

    contents(): Promise<ReadonlyMap<ContentHash, number>> {
        return this.reader.contents()
    }

    problems(): Promise<readonly string[]> {
        return this.reader.problems()
    }

    async commit(expectedHead: ChangeId, meta: ChangeMeta, records: Iterable<SampleRecord>): Promise<ChangeId> {
        const message = commitMessage(meta)
        if (await this.head() !== expectedHead) {
            await this.reader.resolve(expectedHead)
            throw this.stale(expectedHead)
        }
        return this.write(expectedHead, message, recordFiles(records))
    }

    static async create(runner: CommandRunner, dir: string, machine: Machine, now: () => Date): Promise<GitJournal> {
        await runGit(runner, null,
            ['init', '--quiet', '--bare', '--template=', '--object-format=sha1', '-b', 'main', '--', dir])
        // 'committed' covers the objects but not the branch, without which a power cut could lose the change.
        await runGit(runner, dir, ['config', 'core.fsync', 'committed,reference'])
        // The default on macOS leaves synced data in the disk's own cache.
        await runGit(runner, dir, ['config', 'core.fsyncMethod', 'fsync'])
        const journal = new GitJournal(runner, dir, machine, now)
        const message = commitMessage(
            {version: 1, kind: 'init', machine: machine.id, summary: 'Create the journal'})
        await journal.write(null, message, [['format', FORMAT]])
        return journal
    }

    /** Commits files on a temporary ref, then moves the branch only if it is still where expected. */
    private async write(from: ChangeId | null, message: string,
                files: Iterable<readonly [string, string]>): Promise<ChangeId> {
        const ref = `refs/tmp/${randomUUID()}`
        let id: ChangeId | undefined
        try {
            const input = importStream(ref, from, signature(this.machine, this.now()), message, files)
            await this.git.run(['fast-import', '--quiet', '--done'], input)
            id = (await this.git.text(['rev-parse', '--verify', ref])).trim()
            await this.git.run(['update-ref', '--stdin'],
                [`update ${BRANCH} ${id} ${from ?? NO_COMMIT}\ndelete ${ref} ${id}\n`])
            return id
        } catch (e) {
            // The first failure is the one to report, even if tidying up fails too.
            await this.git.run(['update-ref', '-d', ref]).catch(() => undefined)
            return this.settle(e, from, id)
        }
    }

    /**
     * Decides what a failed write did. Git can move the branch and still exit with an error,
     * so the history is what says whether the change was recorded.
     */
    private async settle(failure: unknown, from: ChangeId | null, id: ChangeId | undefined): Promise<ChangeId> {
        let head: ChangeId
        let history: readonly string[]
        try {
            head = await this.head()
            history = (await this.git.text(['rev-list', head])).split('\n')
        } catch {
            throw failure
        }
        if (id !== undefined && history.includes(id)) {
            return id
        }
        if (from && head !== from && failure instanceof ManagerError && failure.code === 'COMMAND_FAILED') {
            throw this.stale(from)
        }
        throw failure
    }

    private stale(expected: ChangeId): ManagerError {
        return new ManagerError('STALE_PLAN', `The journal has moved on from ${expected}`, [expected])
    }
}

async function requireGit(runner: CommandRunner): Promise<void> {
    const version = (await runGit(runner, null, ['version'])).toString().trim()
    const match = /^git version (\d+)\.(\d+)/.exec(version)
    if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 38)) {
        throw new ManagerError('TOOL_MISSING', `Git 2.38 or later is needed; found: ${version}`, [version])
    }
}

async function requireEmpty(dir: string): Promise<void> {
    let empty: boolean
    try {
        empty = (await entriesOf(dir)).length === 0
    } catch (e) {
        if (errorCode(e) !== 'ENOTDIR') {
            throw e
        }
        empty = false
    }
    if (!empty) {
        throw new ManagerError('ALREADY_EXISTS', `Not an empty folder: ${dir}`, [dir])
    }
}

/** Creates a journal whose first change holds only the format file. `now` gives each change its time. */
export async function createJournal(
    runner: CommandRunner, dir: string, machine: Machine, now: () => Date): Promise<GitJournal> {
    await requireGit(runner)
    await requireEmpty(dir)
    return GitJournal.create(runner, dir, machine, now)
}

export async function openJournal(
    runner: CommandRunner, dir: string, machine: Machine, now: () => Date): Promise<GitJournal> {
    const noLibrary = () => new ManagerError('NO_LIBRARY', `There is no journal at ${dir}`, [dir])
    try {
        await access(path.join(dir, 'HEAD'))
    } catch (e) {
        if (errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR') {
            throw noLibrary()
        }
        throw e
    }
    try {
        await runGit(runner, dir, ['rev-parse', '--verify', '--quiet', `${BRANCH}^{commit}`])
    } catch (e) {
        if (!(e instanceof ManagerError) || e.code !== 'COMMAND_FAILED') {
            throw e
        }
        throw new ManagerError('BAD_RECORD', `The journal at ${dir} is damaged: its branch does not lead to `
            + 'a change. Its history may be recoverable, so do not delete it.', [dir, ...e.details])
    }
    const [format] = batchObjects(await runGit(runner, dir, ['cat-file', '--batch'], [`${BRANCH}:format\n`]))
    if (format?.toString() !== FORMAT) {
        throw new ManagerError('BAD_RECORD', `The journal at ${dir} is not in format 1`, ['format'])
    }
    return new GitJournal(runner, dir, machine, now)
}
