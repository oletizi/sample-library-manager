import {readdir} from "node:fs/promises"
import path from "node:path"
import {TextDecoder} from "node:util"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {CHANGE_ID, parseMeta} from "@/manager/journal/change-meta"
import {batchObjects, Git} from "@/manager/journal/git"
import {journalFile, parseRecord} from "@/manager/record"
import {Change, ChangeId, ContentHash, RecordDelta, SampleId, SampleRecord} from "@/manager/types"

export const BRANCH = 'refs/heads/main'
/** Run through a shell because fsck writes its warnings to stderr, which is only returned on failure. */
const FSCK = '!git fsck --full --no-progress --no-dangling 2>&1'

/** A file in the journal that should hold a record. */
interface Entry {
    readonly file: string
    readonly mode: string
    readonly oid: string
}

/** A commit as git tells of it. */
interface LogEntry {
    readonly id: ChangeId
    readonly seconds: number
    readonly machineName: string
    readonly message: string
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

    async records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        const commit = at === undefined ? await this.head() : (await this.resolve(at)).id
        const found = new Map<SampleId, SampleRecord>()
        for (const [entry, bytes] of await this.read(await this.tree(commit))) {
            const record = readRecord(entry, bytes)
            found.set(record.id, record)
        }
        return found
    }

    async changes(): Promise<readonly Change[]> {
        return (await this.log()).map(({id, seconds, machineName, message}) =>
            ({...parseMeta(id, message), id, at: new Date(seconds * 1000), machineName}))
    }

    async deltas(change: ChangeId): Promise<readonly RecordDelta[]> {
        const {id, parent} = await this.resolve(change)
        const range = parent ? [parent, id] : ['--root', id]
        const out = await this.git.text(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', ...range,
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
        for (const list of [async () => this.tree(await this.head()), () => this.versions()]) {
            await attempt(async () => {
                for (const [entry, bytes] of await this.read(await list())) {
                    await attempt(() => void readRecord(entry, bytes))
                }
            })
        }
        return [...found]
    }

    /** Finds a change in the history; git is only ever given IDs that are full hashes. */
    async resolve(change: ChangeId): Promise<{id: ChangeId; parent: ChangeId | undefined}> {
        if (CHANGE_ID.test(change)) {
            const history = await this.git.text(['rev-list', '--parents', await this.head()])
            const line = history.split('\n').find(l => l.startsWith(change))
            if (line) {
                const [id, parent] = line.split(' ')
                return {id, parent}
            }
        }
        throw new ManagerError('NOT_FOUND', `No change ${JSON.stringify(change)}`, [change])
    }

    private async log(): Promise<LogEntry[]> {
        const out = await this.git.text(['log', '-z', '--topo-order', '--no-show-signature', '--encoding=UTF-8',
            '--format=%H%x00%ct%x00%an%x00%B', await this.head()])
        const parts = out.split('\0')
        const found: LogEntry[] = []
        for (let i = 0; i + 3 < parts.length; i += 4) {
            const [id, seconds, machineName, message] = parts.slice(i, i + 4)
            found.push({id, seconds: Number(seconds), machineName, message})
        }
        return found
    }

    /** The record files of one change. */
    private async tree(commit: ChangeId): Promise<Entry[]> {
        const out = await this.git.text(['ls-tree', '-r', '-z', '--full-tree', commit, '--', 'records'])
        return out.split('\0').filter(line => line !== '').map(line => {
            const tab = line.indexOf('\t')
            const [mode, , oid] = line.slice(0, tab).split(' ')
            return {file: line.slice(tab + 1), mode, oid}
        })
    }

    /** Every distinct record text in the history, each listed once. */
    private async versions(): Promise<Entry[]> {
        // No path limit: it would let git leave out a side of a merge.
        const out = await this.git.text(['rev-list', '--objects', await this.head()])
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
        const out = await this.git.run(['cat-file', '--batch'], entries.map(entry => `${entry.oid}\n`))
        return (function* () {
            let i = 0
            for (const bytes of batchObjects(out)) {
                yield [entries[i++], bytes] as const
            }
        })()
    }
}
