import {access} from "node:fs/promises"
import path from "node:path"
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {FileChange, importStream, Machine, signature} from "@/manager/import-stream"
import {historyOf} from "@/manager/journal/altered-files"
import {commitMessage} from "@/manager/journal/change-meta"
import {FORMAT, readFormat, requireFormat} from "@/manager/journal/format"
import {createGit, Git, NO_COMMIT, runGit} from "@/manager/journal/git"
import {HistorySource, pushHistory, SshJournal} from "@/manager/journal/history-source"
import {BRANCH, CHECKED, entriesOf, JournalReader, SampleVersions} from "@/manager/journal/journal-reader"
import {isInboxRef, temporaryRef} from "@/manager/journal/passing-refs"
import {checkReceived} from "@/manager/journal/received-check"
import {acceptHistory, beginFrom, receiveHistory} from "@/manager/journal/receiver"
import {Side} from "@/manager/merge/merge"
import {ConflictEntry, ShownDelta} from "@/manager/merge/types"
import {CommandRunner} from "@/manager/process"
import {journalFile, parseRecord, serializeRecord, UUID} from "@/manager/record"
import {Change, ChangeId, ChangeMeta, ContentHash, RecordDelta, SampleId, SampleRecord} from "@/manager/types"

export interface Journal {
    head(): Promise<ChangeId>

    records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>>

    /** The same at any change that the journal has, also at one that was only received. */
    recordsOf(change: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>>

    conflicts(at?: ChangeId): Promise<ReadonlyMap<SampleId, ConflictEntry>>

    /**
     * Records everything given as one change, or nothing. With `mergedWith` the change has that as its second
     * parent, and `changed` is what differs from `expectedHead`. A change of kind merge must have it, and no
     * other may. Only a merge may drop records. What is dropped or removed must be there.
     *
     * The change is checked before the head moves, and is BAD_RECORD if it fails. A merge is checked for all that other
     * machines refuse. An ordinary change is checked only in itself: that its records and entries can be read, and that
     * the entries say nothing which such a change cannot do. It is not checked whether the whole library is then shown
     * as its writes would have it. Other machines do refuse one that is not, such as one with two samples at one path,
     * so whoever calls this must prevent it: `requireNoClashes` does so for paths, and `settleChange` makes the entries
     * that belong to the records.
     */
    commit(expectedHead: ChangeId, meta: ChangeMeta, changed: ShownDelta, mergedWith?: ChangeId): Promise<ChangeId>

    /** Newest first. */
    changes(): Promise<readonly Change[]>

    /** Compared with the first parent. Only a merge can give a delta without `after`. */
    deltas(change: ChangeId): Promise<readonly RecordDelta[]>

    /** Whether one change has another in its history, or is the same. Each must be in the journal's own or received. */
    contains(head: ChangeId, other: ChangeId): Promise<boolean>

    /**
     * Fetches the head of another machine's journal to `refs/machines/<machine>`, and returns it. Our own history
     * stays as it is. The ref does not move, and the error is JOURNAL_REFUSED, if anything that came cannot be read, if
     * the history does not begin as ours does, or if it lacks the change that the ref was at. If the ref has meanwhile
     * moved on to something newer that contains the head, it stays there.
     */
    receive(from: HistorySource, machine: string): Promise<ChangeId>

    /**
     * The same for what that machine has pushed to a ref below `refs/inbox/<machine>/`, made by `inboxRef`. The ref is
     * removed whether that is accepted or refused.
     */
    accept(ref: string, machine: string): Promise<ChangeId>

    /** Pushes one change of our own history to a new ref in the inbox that another machine has for this one. */
    deliver(head: ChangeId, to: SshJournal, ref: string): Promise<void>

    /** The last head received from each machine, by its ID and in the order of those. */
    received(): Promise<ReadonlyMap<string, ChangeId>>

    /** The change that the history begins with, which is the same on every machine of a library. */
    firstChange(): Promise<ChangeId>

    /** One side of the merge of two changes: what `head` has and `other` lacks. */
    side(head: ChangeId, other: ChangeId): Promise<Side>

    /** Moves our own history to a change that was received and that contains our head. */
    moveTo(expectedHead: ChangeId, head: ChangeId): Promise<void>

    /** Every content in any version up to the head, or to another change that is ours or was received, with its size. */
    contents(at?: ChangeId): Promise<ReadonlyMap<ContentHash, number>>

    /** The same for each sample, also for deleted ones and for conflict copies that are no longer shown. */
    samples(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleVersions>>

    /** Every content that each sample has had, over the whole history. */
    contentsBySample(): Promise<ReadonlyMap<SampleId, ReadonlySet<ContentHash>>>

    /** How many changes of our history are in nothing that was received and in none of those that were accepted elsewhere. */
    countUnsent(accepted: readonly ChangeId[]): Promise<number>

    /** What a machine called itself in its last change that is here, merged or not; null if there is none. */
    nameOf(machine: string): Promise<string | null>

    /**
     * What git fsck finds in our own history and in those received, hook files, and anything in our own that cannot be
     * read. What is left here of a history that was refused is no problem.
     */
    problems(): Promise<readonly string[]>
}

/** An ID becomes part of a file name. */
function requireId(id: SampleId): void {
    if (!UUID.test(id)) {
        throw new ManagerError('BAD_RECORD', `Not the ID of a sample: ${JSON.stringify(id)}`, [id])
    }
}

function* changedFiles({records, conflicts, dropped = []}: ShownDelta): Generator<FileChange> {
    const seen = new Set<SampleId>()
    const see = (id: SampleId) => {
        if (seen.has(id)) {
            throw new ManagerError('BAD_RECORD', `Two records have the id ${id}`, [id])
        }
        seen.add(id)
    }
    for (const record of records) {
        const text = serializeRecord(record)
        parseRecord(record.id, text)
        see(record.id)
        yield [journalFile(record.id), text]
    }
    for (const id of dropped) {
        requireId(id)
        see(id)
        yield [journalFile(id), null]
    }
    for (const [id, entry] of conflicts) {
        requireId(id)
        if (entry !== null && entry.id !== id) {
            throw new ManagerError('BAD_RECORD', `The conflict entry of ${entry.id} is given for ${id}`, [id])
        }
        yield [conflictFile(id), entry === null ? null : serializeConflict(entry)]
    }
}

/** A journal kept in a bare git repository: one file per record or conflict entry, and one commit per change. */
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

    conflicts(at?: ChangeId): Promise<ReadonlyMap<SampleId, ConflictEntry>> {
        return this.reader.conflicts(at)
    }

    changes(): Promise<readonly Change[]> {
        return this.reader.changes()
    }

    deltas(change: ChangeId): Promise<readonly RecordDelta[]> {
        return this.reader.deltas(change)
    }

    recordsOf(change: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        return this.reader.recordsOf(change)
    }

    contents(at?: ChangeId): Promise<ReadonlyMap<ContentHash, number>> {
        return this.reader.contents(at)
    }

    samples(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleVersions>> {
        return this.reader.samples(at)
    }

    contentsBySample(): Promise<ReadonlyMap<SampleId, ReadonlySet<ContentHash>>> {
        return this.reader.contentsBySample()
    }

    countUnsent(accepted: readonly ChangeId[]): Promise<number> {
        return this.reader.countUnsent(accepted)
    }

    nameOf(machine: string): Promise<string | null> {
        return this.reader.nameOf(machine)
    }

    problems(): Promise<readonly string[]> {
        return this.reader.problems()
    }

    async commit(expectedHead: ChangeId, meta: ChangeMeta, changed: ShownDelta,
                 mergedWith?: ChangeId): Promise<ChangeId> {
        const message = commitMessage(meta)
        const {dropped = []} = changed
        if ((meta.kind === 'merge') !== (mergedWith !== undefined)) {
            throw new ManagerError('BAD_RECORD', mergedWith === undefined
                ? 'A merge must name the change it merges with'
                : `Only a merge can have a second parent, not a change of kind ${meta.kind}`, [meta.kind])
        }
        if (mergedWith === undefined && dropped.length > 0) {
            throw new ManagerError('BAD_RECORD', 'Only a merge can remove records', dropped)
        }
        await this.requireHead(expectedHead)
        await this.requireThere(expectedHead, changed)
        if (mergedWith === undefined) {
            return this.write([expectedHead], message, changedFiles(changed))
        }
        await this.reader.requireChanges(mergedWith)
        return this.write([expectedHead, mergedWith], message, changedFiles(changed))
    }

    contains(head: ChangeId, other: ChangeId): Promise<boolean> {
        return this.reader.contains(head, other)
    }

    receive(from: HistorySource, machine: string): Promise<ChangeId> {
        return receiveHistory(this.git, from, {machine, own: this.machine.id}, this.now())
    }

    accept(ref: string, machine: string): Promise<ChangeId> {
        return acceptHistory(this.git, ref, {machine, own: this.machine.id}, this.now())
    }

    async deliver(head: ChangeId, to: SshJournal, ref: string): Promise<void> {
        // The other machine gives the ref, which must not be one that only its own program writes.
        if (!isInboxRef(ref, this.machine.id)) {
            throw new ManagerError('PEER_FAILED', `Not a place where this machine can deliver its changes: ${JSON.stringify(ref)}`, [ref])
        }
        await pushHistory(this.git, (await this.reader.resolve(head)).id, to, ref)
    }

    received(): Promise<ReadonlyMap<string, ChangeId>> {
        return this.reader.received()
    }

    firstChange(): Promise<ChangeId> {
        return this.reader.firstChange()
    }

    side(head: ChangeId, other: ChangeId): Promise<Side> {
        return this.reader.side(head, other)
    }

    async moveTo(expectedHead: ChangeId, head: ChangeId): Promise<void> {
        await this.requireHead(expectedHead)
        if (!await this.reader.contains(head, expectedHead)) {
            throw new ManagerError('BAD_RECORD', `The change ${head} does not contain ${expectedHead}, so moving to it `
                + 'would lose changes', [head, expectedHead])
        }
        try {
            await this.git.run(['update-ref', '--stdin'], [`update ${BRANCH} ${head} ${expectedHead}\n`])
        } catch (e) {
            await this.settle(e, expectedHead, head)
        }
    }

    static async create(runner: CommandRunner, dir: string, machine: Machine, now: () => Date): Promise<GitJournal> {
        await initRepository(runner, dir)
        const journal = new GitJournal(runner, dir, machine, now)
        const message = commitMessage(
            {version: 1, kind: 'init', machine: machine.id, summary: 'Create the journal'})
        await journal.write([], message, [['format', FORMAT]])
        return journal
    }

    private async requireHead(expected: ChangeId): Promise<void> {
        if (await this.head() !== expected) {
            await this.reader.resolve(expected)
            throw this.stale(expected)
        }
    }

    /** Refuses to drop a record or remove an entry that is not there, which git would pass over in silence. */
    private async requireThere(head: ChangeId, {conflicts, dropped = []}: ShownDelta): Promise<void> {
        const removed = [...conflicts].filter(([, entry]) => entry === null).map(([id]) => id)
        const gone = [...dropped, ...removed]
        if (gone.length === 0) {
            return
        }
        gone.forEach(requireId)
        const files = [...dropped.map(journalFile), ...removed.map(conflictFile)]
        const found = await this.git.run(['cat-file', '--batch-check'], files.map(file => `${head}:${file}\n`))
        const missing = found.toString().split('\n').findIndex(line => line.endsWith(' missing'))
        if (missing !== -1) {
            throw new ManagerError('BAD_RECORD', `There is no ${files[missing]} to remove`, [gone[missing]])
        }
    }

    /**
     * Commits files on a temporary ref, checks the change there, then moves the branch only if it is still at the first
     * parent. A merge is checked as another machine will check it. For an ordinary change the comparison of the whole
     * library with its own writes is left out, as `commit` tells, since it would read everything for every change.
     * The first change of a journal is not checked: it is of a kind of its own, and no machine ever receives it as new.
     */
    private async write(parents: readonly ChangeId[], message: string,
                files: Iterable<FileChange>): Promise<ChangeId> {
        const from = parents.length > 0 ? parents[0] : null
        const ref = temporaryRef(this.now())
        let id: ChangeId | undefined
        try {
            const input = importStream(ref, parents, signature(this.machine, this.now()), message, files)
            await this.git.run(['fast-import', '--quiet', '--done'], input)
            id = (await this.git.text(['rev-parse', '--verify', ref])).trim()
            if (from !== null) {
                await checkReceived(this.git, CHECKED, id, await historyOf(this.git, id),
                    parents.length > 1 ? 'whole-library' : 'changes')
            }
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

async function initRepository(runner: CommandRunner, dir: string): Promise<void> {
    await requireGit(runner)
    await requireEmpty(dir)
    await runGit(runner, null,
        ['init', '--quiet', '--bare', '--template=', '--object-format=sha1', '-b', 'main', '--', dir])
    // 'committed' covers the objects but not the branch, without which a power cut could lose the change.
    await runGit(runner, dir, ['config', 'core.fsync', 'committed,reference'])
    // The default on macOS leaves synced data in the disk's own cache.
    await runGit(runner, dir, ['config', 'core.fsyncMethod', 'fsync'])
}

/** Creates a journal whose first change holds only the format file. `now` gives each change its time. */
export async function createJournal(
    runner: CommandRunner, dir: string, machine: Machine, now: () => Date): Promise<GitJournal> {
    return GitJournal.create(runner, dir, machine, now)
}

/**
 * Creates a journal with the history of another machine's, which is checked from its first change on. It is
 * JOURNAL_REFUSED if anything is wrong with that; then, as after any failure, what is in `dir` is of no use.
 */
export async function createJournalFrom(runner: CommandRunner, dir: string, machine: Machine, now: () => Date,
                                        source: HistorySource): Promise<{journal: GitJournal; head: ChangeId}> {
    await initRepository(runner, dir)
    const head = await beginFrom(createGit(runner, dir), source, now())
    return {journal: new GitJournal(runner, dir, machine, now), head}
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
    requireFormat(await readFormat(createGit(runner, dir), BRANCH), dir)
    return new GitJournal(runner, dir, machine, now)
}
