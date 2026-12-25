import {randomUUID} from "node:crypto"
import {access, readdir} from "node:fs/promises"
import path from "node:path"
import {TextDecoder} from "node:util"
import {ManagerError} from "@/manager/errors"
import {CommandRunner} from "@/manager/process"
import {journalFile, parseRecord, serializeRecord} from "@/manager/record"
import {
    Change, ChangeId, ChangeKind, ChangeMeta, ContentHash, RecordDelta, SampleId, SampleRecord,
} from "@/manager/types"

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

export interface Machine {
    readonly id: string
    readonly name: string
}

const BRANCH = 'refs/heads/main'
const FORMAT = '1\n'
const NO_COMMIT = '0'.repeat(40)
const CHANGE_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const KINDS: readonly ChangeKind[] = ['init', 'add', 'edit', 'move', 'delete', 'undo', 'redo']
const CHUNK = 64 * 1024
/** Run through a shell because fsck writes its warnings to stderr, which is only returned on failure. */
const FSCK = '!git fsck --full --no-progress --no-dangling 2>&1'

/** A file in the journal that should hold a record. */
interface Entry {
    readonly file: string
    readonly mode: string
    readonly oid: string
}

function isKind(value: unknown): value is ChangeKind {
    return KINDS.some(kind => kind === value)
}

function isChangeMeta(value: unknown): value is ChangeMeta {
    return typeof value === 'object' && value !== null
        && 'version' in value && value.version === 1
        && 'kind' in value && isKind(value.kind)
        && 'machine' in value && typeof value.machine === 'string'
        && 'summary' in value && typeof value.summary === 'string'
        && (!('target' in value) || (typeof value.target === 'string' && CHANGE_ID.test(value.target)))
        && (!('path' in value) || typeof value.path === 'string')
}

/** The metadata is the last line of the message; everything above it is only for people reading git. */
function parseMeta(id: ChangeId, message: string): ChangeMeta {
    const line = message.replace(/\n+$/, '').split('\n').pop() ?? ''
    let value: unknown
    try {
        value = JSON.parse(line)
    } catch {
        value = undefined
    }
    if (!isChangeMeta(value)) {
        throw new ManagerError('BAD_RECORD', `Bad metadata in change ${id}`, [id])
    }
    return value
}

function commitMessage(meta: ChangeMeta): string {
    const {version, kind, machine, summary, target, path: folder} = meta
    // Absent optional fields are left out of the JSON.
    const line = JSON.stringify({version, kind, machine, summary, target, path: folder})
    if (!isChangeMeta(JSON.parse(line))) {
        throw new ManagerError('BAD_RECORD', `Bad change metadata: ${line}`, [line])
    }
    // Git cuts a message at NUL; the JSON line escapes it.
    return `${summary.replace(/\0/g, '')}\n\n${line}\n`
}

function signature(machine: Machine): string {
    const clean = (text: string) => text.replace(/[<>\n\0]/g, '')
    const id = clean(machine.id)
    return `${clean(machine.name) || id} <${id}@machine.invalid> ${Math.floor(Date.now() / 1000)} +0000`
}

function data(text: string): string {
    return `data ${Buffer.byteLength(text)}\n${text}\n`
}

/** The fast-import commands for one commit. A record that could not be read back stops the stream. */
function* importStream(ref: string, from: ChangeId | null, who: string, message: string,
                       files: Iterable<readonly [string, string]>): Generator<string> {
    let chunk = `commit ${ref}\nauthor ${who}\ncommitter ${who}\n${data(message)}${from ? `from ${from}\n` : ''}`
    for (const [file, text] of files) {
        chunk += `M 100644 inline ${file}\n${data(text)}`
        if (chunk.length >= CHUNK) {
            yield chunk
            chunk = ''
        }
    }
    // With --done, a stream that is cut off is an error rather than a shorter commit.
    yield `${chunk}done\n`
}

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

/** Splits `cat-file --batch` output; a missing object has no bytes. */
function* batchObjects(out: Buffer): Generator<Buffer | null> {
    let at = 0
    while (at < out.length) {
        const end = out.indexOf('\n', at)
        const header = out.toString('utf8', at, end)
        at = end + 1
        if (header.endsWith(' missing')) {
            yield null
            continue
        }
        const size = Number(header.slice(header.lastIndexOf(' ') + 1))
        yield out.subarray(at, at + size)
        at += size + 1
    }
}

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

function readRecord(entry: Entry, bytes: Buffer | null): SampleRecord {
    const id = path.posix.basename(entry.file)
    const bad = (reason: string) => new ManagerError('BAD_RECORD', `Bad record ${JSON.stringify(id)}: ${reason}`, [id])
    if (entry.mode !== '100644' || entry.file !== journalFile(id)) {
        throw bad(`${JSON.stringify(entry.file)} with mode ${entry.mode} is not where a record is kept`)
    }
    if (!bytes) {
        throw bad(`the object ${entry.oid} is missing`)
    }
    let text: string
    try {
        text = utf8.decode(bytes)
    } catch {
        throw bad('the text is not UTF-8')
    }
    return parseRecord(id, text)
}

/** Every git call goes through here, so that none can run a hook, whatever the journal's config says. */
function runGit(runner: CommandRunner, dir: string | null, args: readonly string[],
                input?: Iterable<string>): Promise<Buffer> {
    const where = dir === null ? [] : [`--git-dir=${dir}`]
    return runner.run('git', [...where, '-c', 'core.hooksPath=/dev/null', ...args],
        input === undefined ? {} : {input})
}

/** A journal kept in a bare git repository: one file per record and one commit per change. */
export class GitJournal implements Journal {
    constructor(private readonly runner: CommandRunner, private readonly dir: string,
                private readonly machine: Machine) {
    }

    async head(): Promise<ChangeId> {
        return (await this.text(['rev-parse', '--verify', BRANCH])).trim()
    }

    async records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        const commit = at === undefined ? await this.head() : (await this.resolve(at)).id
        const found = new Map<SampleId, SampleRecord>()
        for (const [entry, bytes] of await this.read(await this.tree(commit))) {
            const record = readRecord(entry, bytes)
            found.set(record.id, record)
        }
        return found
    }

    async commit(expectedHead: ChangeId, meta: ChangeMeta, records: Iterable<SampleRecord>): Promise<ChangeId> {
        const message = commitMessage(meta)
        if (await this.head() !== expectedHead) {
            await this.resolve(expectedHead)
            throw this.stale(expectedHead)
        }
        return this.write(expectedHead, message, recordFiles(records))
    }

    static async create(runner: CommandRunner, dir: string, machine: Machine): Promise<GitJournal> {
        await runGit(runner, null,
            ['init', '--quiet', '--bare', '--template=', '--object-format=sha1', '-b', 'main', '--', dir])
        // 'committed' covers the objects but not the branch, without which a power cut could lose the change.
        await runGit(runner, dir, ['config', 'core.fsync', 'committed,reference'])
        // The default on macOS leaves synced data in the disk's own cache.
        await runGit(runner, dir, ['config', 'core.fsyncMethod', 'fsync'])
        const journal = new GitJournal(runner, dir, machine)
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
            const input = importStream(ref, from, signature(this.machine), message, files)
            await this.git(['fast-import', '--quiet', '--done'], input)
            id = (await this.text(['rev-parse', '--verify', ref])).trim()
            await this.git(['update-ref', '--stdin'],
                [`update ${BRANCH} ${id} ${from ?? NO_COMMIT}\ndelete ${ref} ${id}\n`])
            return id
        } catch (e) {
            // The first failure is the one to report, even if tidying up fails too.
            await this.git(['update-ref', '-d', ref]).catch(() => undefined)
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
            history = (await this.text(['rev-list', head])).split('\n')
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

    async changes(): Promise<readonly Change[]> {
        return (await this.log()).map(({id, seconds, message}) =>
            ({...parseMeta(id, message), id, at: new Date(seconds * 1000)}))
    }

    async deltas(change: ChangeId): Promise<readonly RecordDelta[]> {
        const {id, parent} = await this.resolve(change)
        const range = parent ? [parent, id] : ['--root', id]
        const out = await this.text(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', ...range,
            '--', 'records'])
        const parts = out.split('\0')
        const before: (Entry | null)[] = []
        const after: Entry[] = []
        for (let i = 0; i + 1 < parts.length; i += 2) {
            const [oldMode, mode, oldOid, oid, status] = parts[i].slice(1).split(' ')
            const file = parts[i + 1]
            if (status === 'D') {
                throw new ManagerError('BAD_RECORD', `Change ${id} removes the record ${file}`,
                    [path.posix.basename(file)])
            }
            before.push(status === 'A' ? null : {file, mode: oldMode, oid: oldOid})
            after.push({file, mode, oid})
        }
        const wanted = after.flatMap((entry, i) => {
            const old = before[i]
            return old ? [old, entry] : [entry]
        })
        const records = Array.from(await this.read(wanted), ([entry, bytes]) => readRecord(entry, bytes))
        let next = 0
        return before.map(old => ({before: old ? records[next++] : null, after: records[next++]}))
    }

    async contents(): Promise<ReadonlyMap<ContentHash, number>> {
        const found = new Map<ContentHash, number>()
        for (const [entry, bytes] of await this.read(await this.versions())) {
            const {content} = readRecord(entry, bytes)
            found.set(content.hash, content.size)
        }
        return found
    }

    async problems(): Promise<readonly string[]> {
        // A set: a bad record is found both in the current tree and in the history.
        const found = new Set<string>()
        const attempt = async (check: () => void | Promise<void>) => {
            try {
                await check()
            } catch (e) {
                if (!(e instanceof ManagerError)) {
                    throw e
                }
                found.add([e.message, ...e.details.filter(detail => detail !== '')].join('\n'))
            }
        }
        for (const hook of await entriesOf(path.join(this.dir, 'hooks'))) {
            found.add(`hook file: hooks/${hook}`)
        }
        await attempt(async () => {
            // Listed from the file, so the override that runGit passes does not show up.
            const settings = await this.text(['config', '--local', '--includes', '--list', '-z'])
            for (const setting of settings.split('\0')) {
                const [key, ...value] = setting.split('\n')
                if (key === 'core.hookspath') {
                    found.add(`hook setting in the journal's config: core.hooksPath = ${value.join('\n')}`)
                }
            }
        })
        await attempt(async () => {
            const report = await this.text(['-c', `alias.fsck-merged=${FSCK}`, 'fsck-merged'])
            report.split('\n').filter(line => line !== '').forEach(line => found.add(line))
        })
        await attempt(async () => {
            for (const {id, message} of await this.log()) {
                await attempt(() => void parseMeta(id, message))
            }
        })
        for (const list of [async () => this.tree(await this.head()), () => this.versions()]) {
            await attempt(async () => {
                for (const [entry, bytes] of await this.read(await list())) {
                    await attempt(() => void readRecord(entry, bytes))
                }
            })
        }
        return [...found]
    }

    private git(args: readonly string[], input?: Iterable<string>): Promise<Buffer> {
        return runGit(this.runner, this.dir, args, input)
    }

    private async text(args: readonly string[]): Promise<string> {
        return (await this.git(args)).toString()
    }

    private stale(expected: ChangeId): ManagerError {
        return new ManagerError('STALE_PLAN', `The journal has moved on from ${expected}`, [expected])
    }

    /** Finds a change in the history; git is only ever given IDs that are full hashes. */
    private async resolve(change: ChangeId): Promise<{id: ChangeId; parent: ChangeId | undefined}> {
        if (CHANGE_ID.test(change)) {
            const history = await this.text(['rev-list', '--parents', await this.head()])
            const line = history.split('\n').find(l => l.startsWith(change))
            if (line) {
                const [id, parent] = line.split(' ')
                return {id, parent}
            }
        }
        throw new ManagerError('NOT_FOUND', `No change ${JSON.stringify(change)}`, [change])
    }

    private async log(): Promise<{id: ChangeId; seconds: number; message: string}[]> {
        const out = await this.text(['log', '-z', '--topo-order', '--no-show-signature', '--encoding=UTF-8',
            '--format=%H%x00%ct%x00%B', await this.head()])
        const parts = out.split('\0')
        const found: {id: ChangeId; seconds: number; message: string}[] = []
        for (let i = 0; i + 2 < parts.length; i += 3) {
            found.push({id: parts[i], seconds: Number(parts[i + 1]), message: parts[i + 2]})
        }
        return found
    }

    /** The record files of one change. */
    private async tree(commit: ChangeId): Promise<Entry[]> {
        const out = await this.text(['ls-tree', '-r', '-z', '--full-tree', commit, '--', 'records'])
        return out.split('\0').filter(line => line !== '').map(line => {
            const tab = line.indexOf('\t')
            const [mode, , oid] = line.slice(0, tab).split(' ')
            return {file: line.slice(tab + 1), mode, oid}
        })
    }

    /** Every distinct record text in the history, each listed once. */
    private async versions(): Promise<Entry[]> {
        // No path limit: it would let git leave out a side of a merge.
        const out = await this.text(['rev-list', '--objects', await this.head()])
        const found: Entry[] = []
        for (const line of out.split('\n')) {
            const space = line.indexOf(' ')
            const file = line.slice(space + 1)
            // Commits have no name, and the trees above the records have shorter ones.
            if (space !== -1 && file.startsWith('records/') && file.split('/').length >= 4) {
                // rev-list gives no mode; the current tree's modes are checked by tree().
                found.push({file, mode: '100644', oid: line.slice(0, space)})
            }
        }
        return found
    }

    /** Pairs each entry with its bytes, using one git process for all of them. */
    private async read(entries: readonly Entry[]): Promise<Iterable<readonly [Entry, Buffer | null]>> {
        const out = await this.git(['cat-file', '--batch'], entries.map(entry => `${entry.oid}\n`))
        return (function* () {
            let i = 0
            for (const bytes of batchObjects(out)) {
                yield [entries[i++], bytes] as const
            }
        })()
    }
}

async function entriesOf(dir: string): Promise<string[]> {
    try {
        return await readdir(dir)
    } catch (e) {
        if (isSystemError(e, 'ENOENT')) {
            return []
        }
        throw e
    }
}

function isSystemError(e: unknown, code: string): boolean {
    return typeof e === 'object' && e !== null && 'code' in e && e.code === code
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
        if (!isSystemError(e, 'ENOTDIR')) {
            throw e
        }
        empty = false
    }
    if (!empty) {
        throw new ManagerError('ALREADY_EXISTS', `Not an empty folder: ${dir}`, [dir])
    }
}

/** Creates a journal whose first change holds only the format file. */
export async function createJournal(runner: CommandRunner, dir: string, machine: Machine): Promise<GitJournal> {
    await requireGit(runner)
    await requireEmpty(dir)
    return GitJournal.create(runner, dir, machine)
}

export async function openJournal(runner: CommandRunner, dir: string, machine: Machine): Promise<GitJournal> {
    const noLibrary = () => new ManagerError('NO_LIBRARY', `There is no journal at ${dir}`, [dir])
    try {
        await access(path.join(dir, 'HEAD'))
    } catch (e) {
        if (isSystemError(e, 'ENOENT') || isSystemError(e, 'ENOTDIR')) {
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
    return new GitJournal(runner, dir, machine)
}
