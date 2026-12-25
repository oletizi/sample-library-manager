import {readdir} from "node:fs/promises"
import path from "node:path"
import {TextDecoder} from "node:util"
import {conflictFile, parseConflict} from "@/manager/conflict-record"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {CHANGE_ID, parseMeta} from "@/manager/journal/change-meta"
import {batchObjects, Git} from "@/manager/journal/git"
import {ConflictEntry} from "@/manager/merge/types"
import {journalFile, parseRecord} from "@/manager/record"
import {Change, ChangeId, ContentHash, RecordDelta, SampleId, SampleRecord} from "@/manager/types"

export const BRANCH = 'refs/heads/main'
/** Run through a shell because fsck writes its warnings to stderr, which is only returned on failure. */
const FSCK = '!git fsck --full --no-progress --no-dangling 2>&1'

/** A file in the journal that should hold a record or a conflict entry. */
interface Entry {
    readonly file: string
    readonly mode: string
    readonly oid: string
}

/** A commit as git tells of it. */
interface LogEntry {
    readonly id: ChangeId
    readonly parents: readonly ChangeId[]
    readonly seconds: number
    readonly machineName: string
    readonly message: string
}

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

/** One kind of text that the journal keeps for samples, in a folder of its own. */
interface Kind<T> {
    readonly folder: string
    readonly title: string
    fileOf(id: SampleId): string
    parse(id: SampleId, text: string): T
}

const RECORDS: Kind<SampleRecord> = {folder: 'records', title: 'record', fileOf: journalFile, parse: parseRecord}
const CONFLICTS: Kind<ConflictEntry> =
    {folder: 'conflicts', title: 'conflict entry', fileOf: conflictFile, parse: parseConflict}

function readEntry<T>({title, fileOf, parse}: Kind<T>, entry: Entry, bytes: Buffer | null): T {
    const id = path.posix.basename(entry.file)
    const bad = (reason: string) => new ManagerError('BAD_RECORD', `Bad ${title} ${JSON.stringify(id)}: ${reason}`, [id])
    if (entry.mode !== '100644' || entry.file !== fileOf(id)) {
        throw bad(`${JSON.stringify(entry.file)} with mode ${entry.mode} is not where a ${title} is kept`)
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
    return parse(id, text)
}

function noChange(change: ChangeId): ManagerError {
    return new ManagerError('NOT_FOUND', `No change ${JSON.stringify(change)}`, [change])
}

/** The names in a folder; none if there is no such folder. */
export async function entriesOf(dir: string): Promise<string[]> {
    try {
        return await readdir(dir)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return []
        }
        throw e
    }
}

/** Reads the history of a journal. */
export class JournalReader {
    constructor(private readonly git: Git, private readonly dir: string) {
    }

    async head(): Promise<ChangeId> {
        return (await this.git.text(['rev-parse', '--verify', BRANCH])).trim()
    }

    records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        return this.all(RECORDS, at)
    }

    conflicts(at?: ChangeId): Promise<ReadonlyMap<SampleId, ConflictEntry>> {
        return this.all(CONFLICTS, at)
    }

    async changes(): Promise<readonly Change[]> {
        return (await this.log()).map(({id, parents, seconds, machineName, message}) =>
            ({...parseMeta(id, message), id, at: new Date(seconds * 1000), machineName, parents}))
    }

    async deltas(change: ChangeId): Promise<readonly RecordDelta[]> {
        const {id, parents} = await this.resolve(change)
        const range = parents.length > 0 ? [parents[0], id] : ['--root', id]
        const out = await this.git.text(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', ...range,
            '--', RECORDS.folder])
        const parts = out.split('\0')
        const altered: {before: Entry | null; after: Entry}[] = []
        const dropped: Entry[] = []
        for (let i = 0; i + 1 < parts.length; i += 2) {
            const [oldMode, mode, oldOid, oid, status] = parts[i].slice(1).split(' ')
            const file = parts[i + 1]
            const old = {file, mode: oldMode, oid: oldOid}
            if (status !== 'D') {
                altered.push({before: status === 'A' ? null : old, after: {file, mode, oid}})
            } else if (parents.length > 1) {
                dropped.push(old)
            } else {
                throw new ManagerError('BAD_RECORD', `Change ${id} removes the record ${file}`,
                    [path.posix.basename(file)])
            }
        }
        const wanted = [...altered.flatMap(({before, after}) => before ? [before, after] : [after]), ...dropped]
        const records = Array.from(await this.read(wanted), ([entry, bytes]) => readEntry(RECORDS, entry, bytes))
        let next = 0
        return [
            ...altered.map(({before}) => ({before: before ? records[next++] : null, after: records[next++]})),
            ...dropped.map(() => ({before: records[next++], after: null})),
        ]
    }

    async contents(): Promise<ReadonlyMap<ContentHash, number>> {
        const found = new Map<ContentHash, number>()
        for (const [entry, bytes] of await this.read(await this.versions(RECORDS.folder))) {
            const {content} = readEntry(RECORDS, entry, bytes)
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
            const settings = await this.git.text(['config', '--local', '--includes', '--list', '-z'])
            for (const setting of settings.split('\0')) {
                const [key, ...value] = setting.split('\n')
                if (key === 'core.hookspath') {
                    found.add(`hook setting in the journal's config: core.hooksPath = ${value.join('\n')}`)
                }
            }
        })
        await attempt(async () => {
            const report = await this.git.text(['-c', `alias.fsck-merged=${FSCK}`, 'fsck-merged'])
            report.split('\n').filter(line => line !== '').forEach(line => found.add(line))
        })
        await attempt(async () => {
            for (const {id, message} of await this.log()) {
                await attempt(() => void parseMeta(id, message))
            }
        })
        for (const kind of [RECORDS, CONFLICTS]) {
            for (const list of [async () => this.tree(kind.folder, await this.head()), () => this.versions(kind.folder)]) {
                await attempt(async () => {
                    for (const [entry, bytes] of await this.read(await list())) {
                        await attempt(() => void readEntry<unknown>(kind, entry, bytes))
                    }
                })
            }
        }
        return [...found]
    }

    /** Finds a change in the history; git is only ever given IDs that are full hashes. */
    async resolve(change: ChangeId): Promise<{id: ChangeId; parents: readonly ChangeId[]}> {
        if (CHANGE_ID.test(change)) {
            const history = await this.git.text(['rev-list', '--parents', await this.head()])
            const line = history.split('\n').find(l => l.startsWith(change))
            if (line) {
                const [id, ...parents] = line.split(' ')
                return {id, parents}
            }
        }
        throw noChange(change)
    }

    /** Refuses what is not the full ID of a change that the journal has, in its own history or received. */
    async requireChange(change: ChangeId): Promise<void> {
        if (!CHANGE_ID.test(change)
            || !(await this.git.run(['cat-file', '--batch-check'], [`${change}\n`])).toString().startsWith(`${change} commit `)) {
            throw noChange(change)
        }
    }

    /** Everything of one kind, as it was after a change. */
    private async all<T extends {readonly id: SampleId}>(kind: Kind<T>, at?: ChangeId): Promise<Map<SampleId, T>> {
        const commit = at === undefined ? await this.head() : (await this.resolve(at)).id
        const found = new Map<SampleId, T>()
        for (const [entry, bytes] of await this.read(await this.tree(kind.folder, commit))) {
            const value = readEntry(kind, entry, bytes)
            found.set(value.id, value)
        }
        return found
    }

    private async log(): Promise<LogEntry[]> {
        const out = await this.git.text(['log', '-z', '--topo-order', '--no-show-signature', '--encoding=UTF-8',
            '--format=%H%x00%P%x00%ct%x00%an%x00%B', await this.head()])
        const parts = out.split('\0')
        const found: LogEntry[] = []
        for (let i = 0; i + 4 < parts.length; i += 5) {
            const [id, parents, seconds, machineName, message] = parts.slice(i, i + 5)
            found.push({id, parents: parents === '' ? [] : parents.split(' '), seconds: Number(seconds), machineName, message})
        }
        return found
    }

    /** The files that one change has in a folder. */
    private async tree(folder: string, commit: ChangeId): Promise<Entry[]> {
        const out = await this.git.text(['ls-tree', '-r', '-z', '--full-tree', commit, '--', folder])
        return out.split('\0').filter(line => line !== '').map(line => {
            const tab = line.indexOf('\t')
            const [mode, , oid] = line.slice(0, tab).split(' ')
            return {file: line.slice(tab + 1), mode, oid}
        })
    }

    /** Every distinct text that a folder has had in the history, each listed once. */
    private async versions(folder: string): Promise<Entry[]> {
        // No path limit: it would let git leave out a side of a merge.
        const out = await this.git.text(['rev-list', '--objects', await this.head()])
        const found: Entry[] = []
        for (const line of out.split('\n')) {
            const space = line.indexOf(' ')
            const file = line.slice(space + 1)
            // Commits have no name, and the trees above the files have shorter ones.
            if (space !== -1 && file.startsWith(`${folder}/`) && file.split('/').length >= 4) {
                // rev-list gives no mode; the current tree's modes are checked by tree().
                found.push({file, mode: '100644', oid: line.slice(0, space)})
            }
        }
        return found
    }

    /** Pairs each entry with its bytes, using one git process for all of them. */
    private async read(entries: readonly Entry[]): Promise<Iterable<readonly [Entry, Buffer | null]>> {
        const out = await this.git.run(['cat-file', '--batch'], entries.map(entry => `${entry.oid}\n`))
        return (function* () {
            let i = 0
            for (const bytes of batchObjects(out)) {
                yield [entries[i++], bytes] as const
            }
        })()
    }
}
