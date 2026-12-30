import path from "node:path"
import {TextDecoder} from "node:util"
import {conflictFile, parseConflict} from "@/manager/conflict-record"
import {ManagerError} from "@/manager/errors"
import {parseRules} from "@/manager/holding/rules-file"
import {Rules} from "@/manager/holding/rules"
import {isMachineId} from "@/manager/journal/change-meta"
import {batchObjects, Git} from "@/manager/journal/git"
import {ConflictEntry, Shown} from "@/manager/merge/types"
import {journalFile, parseRecord} from "@/manager/record"
import {ChangeId, SampleId, SampleRecord} from "@/manager/types"

/** A file in the journal that should hold a record, a conflict entry or the rules of a machine. */
export interface Entry {
    readonly file: string
    readonly mode: string
    /** What git finds its text by. */
    readonly oid: string
}

/** One kind of text that the journal keeps, for samples or for machines, in a folder of its own. */
export interface Kind<T> {
    readonly folder: string
    readonly title: string
    /** How many names the path of a file has. */
    readonly depth: number
    fileOf(id: string): string
    parse(id: string, text: string): T
}

export const RECORDS: Kind<SampleRecord> =
    {folder: 'records', title: 'record', depth: 4, fileOf: journalFile, parse: parseRecord}
export const CONFLICTS: Kind<ConflictEntry> =
    {folder: 'conflicts', title: 'conflict entry', depth: 4, fileOf: conflictFile, parse: parseConflict}

function parseRulesOf(machine: string, text: string): Rules {
    if (!isMachineId(machine)) {
        throw new ManagerError('BAD_RECORD', `Bad rules: ${JSON.stringify(machine)} is not the ID of a machine`, [machine])
    }
    return parseRules(machine, text)
}

/** The machine whose rules are in a file. */
export function machineOf(file: string): string {
    return path.posix.basename(file)
}

/** The rules of each machine that does not hold everything, by its ID. */
export const HOLDINGS: Kind<Rules> =
    {folder: 'holdings', title: 'file of rules', depth: 2, fileOf: machine => `holdings/${machine}`, parse: parseRulesOf}

export function isIn({folder}: Kind<unknown>, file: string): boolean {
    return file.startsWith(`${folder}/`)
}

const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

export function readEntry<T>({title, fileOf, parse}: Kind<T>, entry: Entry, bytes: Buffer | null): T {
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

/** The files that one change has in some folders. */
export async function listFolders(git: Git, commit: ChangeId, ...folders: readonly string[]): Promise<Entry[]> {
    const out = await git.text(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...folders])
    return out.split('\0').filter(line => line !== '').map(line => {
        const tab = line.indexOf('\t')
        const [mode, , oid] = line.slice(0, tab).split(' ')
        return {file: line.slice(tab + 1), mode, oid}
    })
}

/** Pairs each entry with its bytes, using one git process for all of them. */
export async function readObjects<E extends Entry>(git: Git, entries: readonly E[]):
    Promise<Iterable<readonly [E, Buffer | null]>> {
    const out = await git.run(['cat-file', '--batch'], entries.map(entry => `${entry.oid}\n`))
    return (function* () {
        let i = 0
        for (const bytes of batchObjects(out)) {
            yield [entries[i++], bytes] as const
        }
    })()
}

/** Everything of one kind, as it was after a change. */
export async function readFolder<T extends {readonly id: SampleId}>(
    git: Git, kind: Kind<T>, commit: ChangeId): Promise<Map<SampleId, T>> {
    const found = new Map<SampleId, T>()
    for (const [entry, bytes] of await readObjects(git, await listFolders(git, commit, kind.folder))) {
        const value = readEntry(kind, entry, bytes)
        found.set(value.id, value)
    }
    return found
}

/** The library as it was shown after a change, which must be one that git is sure to have. */
export async function readShown(git: Git, commit: ChangeId): Promise<Shown> {
    const records = new Map<SampleId, SampleRecord>()
    const conflicts = new Map<SampleId, ConflictEntry>()
    const holdings = new Map<string, Rules>()
    const entries = await listFolders(git, commit, RECORDS.folder, CONFLICTS.folder, HOLDINGS.folder)
    for (const [entry, bytes] of await readObjects(git, entries)) {
        if (isIn(RECORDS, entry.file)) {
            const record = readEntry(RECORDS, entry, bytes)
            records.set(record.id, record)
        } else if (isIn(HOLDINGS, entry.file)) {
            holdings.set(machineOf(entry.file), readEntry(HOLDINGS, entry, bytes))
        } else {
            const conflict = readEntry(CONFLICTS, entry, bytes)
            conflicts.set(conflict.id, conflict)
        }
    }
    return {records, conflicts, holdings}
}
