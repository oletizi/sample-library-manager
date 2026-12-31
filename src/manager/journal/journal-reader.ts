import {readdir, stat} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {FolderMove} from "@/manager/holding/follow"
import {CHANGE_ID, dateOf, parseMeta} from "@/manager/journal/change-meta"
import {changesSince, historyOf, LoggedChange} from "@/manager/journal/altered-files"
import {CONFLICTS, Entry, HOLDINGS, isIn, Kind, listFolders, readEntry, readFolder, readObjects, RECORDS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {movesSince} from "@/manager/journal/moves"
import {faultsInHistory} from "@/manager/journal/object-check"
import {readSide} from "@/manager/journal/side-reader"
import {readWrittenRules, WrittenRules} from "@/manager/journal/written-rules"
import {Side} from "@/manager/merge/merge"
import {ConflictEntry} from "@/manager/merge/types"
import {Change, ChangeId, ContentHash, LibraryPath, RecordDelta, SampleId, SampleRecord} from "@/manager/types"

export const BRANCH = 'refs/heads/main'
/** The heads received from other machines. Whatever they lead to has been checked. */
export const RECEIVED = 'refs/machines'
/** Whatever these lead to was made here, or was checked when it came. What is in the inbox was not. */
export const CHECKED: readonly string[] = [BRANCH, `--glob=${RECEIVED}/*`]

/** All that a sample has been. */
export interface SampleVersions {
    /** Where it is, or was last. */
    readonly lastPath: LibraryPath
    /** Every content that it has had, with its size. */
    readonly contents: ReadonlyMap<ContentHash, number>
}

/** A commit as git tells of it. */
interface LogEntry {
    readonly id: ChangeId
    readonly parents: readonly ChangeId[]
    readonly seconds: string
    readonly machineName: string
    readonly message: string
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

/** Whether there is a file that is not empty. */
export async function hasText(file: string): Promise<boolean> {
    try {
        return (await stat(file)).size > 0
    } catch (e) {
        if (errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR') {
            return false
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

    /** The change that all of the history begins with. */
    async firstChange(): Promise<ChangeId> {
        const [first] = (await this.git.text(['rev-list', '--max-parents=0', BRANCH])).split('\n')
        return first
    }

    async received(): Promise<ReadonlyMap<string, ChangeId>> {
        const out = await this.git.text(['for-each-ref', '--format=%(refname) %(objectname)', RECEIVED])
        return new Map(out.split('\n').filter(line => line !== '').map((line): [string, ChangeId] => {
            const [ref, id] = line.split(' ')
            return [ref.slice(RECEIVED.length + 1), id]
        }))
    }

    async records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        return readFolder(this.git, RECORDS, await this.commitAt(at))
    }

    /** The records at any change that the journal has, also at one that was only received. */
    async recordsOf(change: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>> {
        await this.requireChanges(change)
        return readFolder(this.git, RECORDS, change)
    }

    async conflicts(at?: ChangeId): Promise<ReadonlyMap<SampleId, ConflictEntry>> {
        return readFolder(this.git, CONFLICTS, await this.commitAt(at))
    }

    async changes(): Promise<readonly Change[]> {
        const changes = (await this.log()).map(({id, parents, seconds, machineName, message}): Change =>
            ({...parseMeta(id, message), id, at: dateOf(id, seconds), machineName, parents}))
        // What a machine is called now can differ from what it was when it was merged, so that only its ID is recorded.
        const names = new Map<string, string>()
        for (const {machine, machineName} of changes) {
            if (!names.has(machine)) {
                names.set(machine, machineName)
            }
        }
        return changes.map(change => {
            const fromName = change.from === undefined ? undefined : names.get(change.from)
            return fromName === undefined ? change : {...change, fromName}
        })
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
        const records = Array.from(await readObjects(this.git, wanted), ([entry, bytes]) => readEntry(RECORDS, entry, bytes))
        let next = 0
        return [
            ...altered.map(({before}) => ({before: before ? records[next++] : null, after: records[next++]})),
            ...dropped.map(() => ({before: records[next++], after: null})),
        ]
    }

    async samples(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleVersions>> {
        const found = new Map<SampleId, {lastPath: LibraryPath; contents: Map<ContentHash, number>}>()
        // The newest come first, so the first path of a sample is its last.
        for (const [entry, bytes] of await readObjects(this.git, await this.versions(RECORDS, at))) {
            const {id, path: name, content} = readEntry(RECORDS, entry, bytes)
            const versions = found.get(id) ?? {lastPath: name, contents: new Map()}
            versions.contents.set(content.hash, content.size)
            found.set(id, versions)
        }
        return found
    }

    /** Every content that each sample has had, up to the head. */
    async contentsBySample(): Promise<ReadonlyMap<SampleId, ReadonlySet<ContentHash>>> {
        return new Map(Array.from(await this.samples(), ([id, {contents}]) => [id, new Set(contents.keys())]))
    }

    async contents(at?: ChangeId): Promise<ReadonlyMap<ContentHash, number>> {
        return new Map([...(await this.samples(at)).values()].flatMap(({contents}) => [...contents]))
    }

    /** How many changes of our history none of these leads to, nor anything that was received. Those that we lack do not count. */
    async countUnsent(accepted: readonly ChangeId[]): Promise<number> {
        const ours = await historyOf(this.git, BRANCH)
        const known = await historyOf(this.git, ...accepted.filter(change => ours.has(change)), `--glob=${RECEIVED}/*`)
        return [...ours.keys()].filter(change => !known.has(change)).length
    }

    /** What a machine called itself in its last change that the journal has; null if it has none of it. */
    async nameOf(machine: string): Promise<string | null> {
        for (const {id, machineName, message} of await this.log(CHECKED)) {
            try {
                if (parseMeta(id, message).machine === machine) {
                    return machineName
                }
            } catch (e) {
                // This is asked about histories with which something is wrong.
                if (!(e instanceof ManagerError) || e.code !== 'BAD_RECORD') {
                    throw e
                }
            }
        }
        return null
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
        // The Finder leaves its file in every folder that it shows, and git runs nothing of that name.
        for (const hook of (await entriesOf(path.join(this.dir, 'hooks'))).filter(name => name !== '.DS_Store')) {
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
            const replaced = await this.git.text(['for-each-ref', '--format=%(refname)', 'refs/replace'])
            replaced.split('\n').filter(ref => ref !== '').forEach(ref => found.add(`${ref} would give git something else to read`))
        })
        if (await hasText(path.join(this.dir, 'info', 'grafts'))) {
            found.add('info/grafts gives changes other parents than they were recorded with')
        }
        await attempt(async () => {
            (await faultsInHistory(this.git, CHECKED)).forEach(line => found.add(line))
        })
        await attempt(async () => {
            for (const {id, seconds, message} of await this.log()) {
                await attempt(() => void parseMeta(id, message))
                await attempt(() => void dateOf(id, seconds))
            }
        })
        for (const kind of [RECORDS, CONFLICTS, HOLDINGS]) {
            for (const list of [async () => listFolders(this.git, await this.head(), kind.folder), () => this.versions(kind)]) {
                await attempt(async () => {
                    for (const [entry, bytes] of await readObjects(this.git, await list())) {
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

    /**
     * Refuses what is not the full ID of a change that the journal has, in its own history or received. One that git
     * has but neither leads to was refused when it came, or was never checked.
     */
    async requireChanges(...changes: readonly ChangeId[]): Promise<void> {
        const known = await historyOf(this.git, ...CHECKED)
        const unknown = changes.find(change => !known.has(change))
        if (unknown !== undefined) {
            throw noChange(unknown)
        }
    }

    /** Whether one change has another in its history, or is the same. */
    async contains(head: ChangeId, other: ChangeId): Promise<boolean> {
        await this.requireChanges(head, other)
        return (await historyOf(this.git, head)).has(other)
    }

    /** What only `head` has, of what the two histories hold. */
    async side(head: ChangeId, other: ChangeId): Promise<Side> {
        await this.requireChanges(head, other)
        return readSide(this.git, head, other)
    }

    async writtenRules(machine: string, at?: ChangeId): Promise<WrittenRules> {
        if (at !== undefined) {
            await this.requireChanges(at)
        }
        return readWrittenRules(this.git, machine, at ?? await this.head())
    }

    async movesSince(known: ChangeId, head: ChangeId): Promise<readonly FolderMove[]> {
        await this.requireChanges(known, head)
        return movesSince(this.git, known, head)
    }

    /** The change itself, or the head if none is given. */
    private async commitAt(at?: ChangeId): Promise<ChangeId> {
        return at === undefined ? this.head() : (await this.resolve(at)).id
    }

    private async log(heads?: readonly string[]): Promise<LogEntry[]> {
        const out = await this.git.text(['log', '-z', '--topo-order', '--no-show-signature', '--encoding=UTF-8',
            '--format=%H%x00%P%x00%ct%x00%an%x00%B', ...heads ?? [await this.head()]])
        const parts = out.split('\0')
        const found: LogEntry[] = []
        for (let i = 0; i + 4 < parts.length; i += 5) {
            const [id, parents, seconds, machineName, message] = parts.slice(i, i + 5)
            found.push({id, parents: parents === '' ? [] : parents.split(' '), seconds, machineName, message})
        }
        return found
    }

    /**
     * Every file of one kind with every text that it has had, each pair listed once: two files can have the same text. A file's last
     * place in the history comes first, as our own side tells it where there are several.
     */
    private async versions(kind: Kind<unknown>, at?: ChangeId): Promise<Entry[]> {
        if (at !== undefined) {
            await this.requireChanges(at)
        }
        const head = at ?? await this.head()
        const [own, others]: [LoggedChange[], LoggedChange[]] = [[], []]
        let next: ChangeId | undefined = head
        for (const change of await changesSince(this.git, [], head)) {
            // A merge is compared with its first parent, so whatever it has is told by itself or on that side.
            if (change.id === next) {
                own.push(change)
                next = change.parents[0]
            } else {
                others.push(change)
            }
        }
        const found = new Map<string, Entry>()
        for (const {files} of [...own, ...others]) {
            for (const {before, after} of files.values()) {
                // What is removed was there until then.
                const entry = after ?? before
                if (entry !== null && isIn(kind, entry.file) && !found.has(`${entry.oid} ${entry.file}`)) {
                    found.set(`${entry.oid} ${entry.file}`, entry)
                }
            }
        }
        return [...found.values()]
    }
}
