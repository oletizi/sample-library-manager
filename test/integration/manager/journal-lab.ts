/** Journals of several machines in a temporary folder, all copied from one start. */
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {Rules} from "@/manager/holding/rules"
import {Machine} from "@/manager/import-stream"
import {inboxRef} from "@/manager/journal/passing-refs"
import {readShown} from "@/manager/journal/entries"
import {createGit} from "@/manager/journal/git"
import {createJournal, GitJournal, openJournal} from "@/manager/journal/git-journal"
import {MergedHistory, mergeHistory} from "@/manager/merge/history-merger"
import {settleAsShown, settleChange} from "@/manager/merge/settle"
import {ConflictEntry, Shown, ShownDelta} from "@/manager/merge/types"
import {CommandRunner, createCommandRunner} from "@/manager/process"
import {ChangeId, ChangeKind, ChangeMeta, SampleId, SampleRecord} from "@/manager/types"
import {createFakeSsh, FakeSsh} from "./fake-ssh"

export const runner: CommandRunner = createCommandRunner()
export const NONE: ReadonlyMap<SampleId, ConflictEntry | null> = new Map()

/** One machine with its journal, and a clock that need not be right. */
export interface Station {
    readonly machine: Machine
    readonly dir: string
    readonly journal: GitJournal
    readonly clock: {now: Date}
    meta(kind: ChangeKind): ChangeMeta
    shown(at?: ChangeId): Promise<Shown>
    /** Records what a delta says as an ordinary change. */
    commit(delta: ShownDelta): Promise<ChangeId>
    /** Records what the owner asks for, given as the records that are to be. */
    change(...wanted: readonly SampleRecord[]): Promise<ChangeId>
    settle(...ids: readonly SampleId[]): Promise<ChangeId>
    /** Records which folders this machine holds from now on, or with null that it holds everything. */
    hold(rules: Rules | null): Promise<ChangeId>
    receive(from: Station): Promise<ChangeId>
    /** The same as over SSH. */
    receiveOverSsh(from: Station): Promise<ChangeId>
    /** Pushes our head to a new ref in the inbox of the other, and returns the ref. */
    deliver(to: Station): Promise<string>
    /** Receives the other's changes and merges them. */
    pull(from: Station): Promise<MergedHistory>
    git(args: readonly string[], input?: string): Promise<string>
    /** Every ref with what it is at. */
    refs(): Promise<string>
    /** Puts a change on the branch without the journal's checks; null removes a file. */
    commitRaw(files: Record<string, string | null>, options?: RawOptions): Promise<ChangeId>
}

export interface RawOptions {
    readonly message?: string
    readonly mode?: string
    readonly mergedWith?: ChangeId
}

export interface JournalLab {
    readonly root: string
    readonly ssh: FakeSsh
    /** A machine of its own whose journal is a copy of another's, or else of the empty one that all begin with. */
    station(name: string, from?: Station): Promise<Station>
    cleanUp(): void
}

export async function createJournalLab(): Promise<JournalLab> {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journals-')))
    const start = path.join(root, 'start')
    await createJournal(runner, start, {id: randomUUID(), name: 'start'}, () => new Date())
    // These journals need not survive a power cut, and waiting for the disk is most of the time a change takes.
    await runner.run('git', [`--git-dir=${start}`, 'config', 'core.fsync', 'none'])

    const ssh = createFakeSsh(root)
    let count = 0

    async function station(name: string, from?: Station): Promise<Station> {
        const dir = path.join(root, `${name}-${count++}`)
        fs.cpSync(from?.dir ?? start, dir, {recursive: true})
        const clock = {now: new Date()}
        const machine = {id: randomUUID(), name}
        const journal = await openJournal(runner, dir, machine, () => clock.now)
        const meta = (kind: ChangeKind): ChangeMeta => ({
            version: 1, kind, machine: machine.id, summary: `${kind} on ${name}`, ...kind === 'merge' ? {from: 'another'} : {},
        })
        const git = async (args: readonly string[], input?: string) =>
            (await runner.run('git', [`--git-dir=${dir}`, ...args], input === undefined ? {} : {input: [input]})).toString().trim()

        const self: Station = {
            machine, dir, journal, clock, meta, git,
            async shown(at) {
                const {holdings} = await readShown(createGit(runner, dir), at ?? await journal.head())
                return {records: await journal.records(at), conflicts: await journal.conflicts(at), holdings}
            },
            commit: async delta => journal.commit(await journal.head(), meta('edit'), delta),
            change: async (...wanted) => self.commit(settleChange(await self.shown(), wanted)),
            settle: async (...ids) => self.commit(settleAsShown(await self.shown(), new Set(ids))),
            hold: async rules => journal.commit(await journal.head(), meta(rules === null ? 'hold' : 'release'),
                {records: [], conflicts: NONE, holdings: new Map([[machine.id, rules]])}),
            receive: from => journal.receive({kind: 'folder', folder: from.dir}, from.machine.id),
            receiveOverSsh: from =>
                journal.receive({kind: 'ssh', address: 'other', journal: from.dir, ssh: ssh.words}, from.machine.id),
            async deliver(to) {
                const ref = inboxRef(machine.id, to.clock.now)
                await journal.deliver(await journal.head(), {address: 'other', journal: to.dir, ssh: ssh.words}, ref)
                return ref
            },
            pull: async from => mergeHistory(journal, await self.receive(from), meta('merge')),
            refs: () => git(['for-each-ref', '--format=%(refname) %(objectname)']),
            async commitRaw(files, {message, mode = '100644', mergedWith} = {}) {
                const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`
                const text = message ?? `raw\n\n${JSON.stringify(meta(mergedWith === undefined ? 'edit' : 'merge'))}\n`
                await git(['fast-import', '--quiet', '--done'], 'commit refs/heads/main\n'
                    + `committer x <x@machine.invalid> 0 +0000\n${data(text)}from ${await journal.head()}\n`
                    + (mergedWith === undefined ? '' : `merge ${mergedWith}\n`)
                    + Object.entries(files).map(([file, content]) =>
                        content === null ? `D ${file}\n` : `M ${mode} inline ${file}\n${data(content)}`).join('') + 'done\n')
                return journal.head()
            },
        }
        return self
    }

    return {root, ssh, station, cleanUp: () => fs.rmSync(root, {recursive: true, force: true})}
}
