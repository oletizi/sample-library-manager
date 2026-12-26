import path from "node:path"
import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {changesSince, LoggedChange, Parents} from "@/manager/journal/altered-files"
import {dateOf, parseMeta} from "@/manager/journal/change-meta"
import {CONFLICTS, Entry, isIn, readEntry, readObjects, readShown, RECORDS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {readSamples, SampleAt, SampleReader} from "@/manager/journal/sample-reader"
import {show} from "@/manager/merge/show"
import {ConflictEntry, Field, SampleWrites, Shown, Write} from "@/manager/merge/types"
import {FIELDS, readWrites, writtenFields} from "@/manager/merge/writes"
import {ChangeId, SampleId} from "@/manager/types"

/** The folders of records and entries, and the two levels below each. */
const FOLDER = /^(?:records|conflicts)(?:\/[0-9a-f]{2}){0,2}$/
/** How many samples are looked up at once, so that a history of many merges does not fill the memory. */
const AT_ONCE = 20_000

function bad(reason: string, ...details: readonly string[]): ManagerError {
    return new ManagerError('BAD_RECORD', reason, details)
}

/** Refuses a change that is malformed in itself, whatever its files say. */
function checkChange({id, parents, seconds, message, files, folders}: LoggedChange): void {
    const {kind} = parseMeta(id, message)
    dateOf(id, seconds)
    if (parents.length !== (kind === 'merge' ? 2 : 1)) {
        throw bad(`The change ${id} is of kind ${kind}, but was made from ${parents.length} others`, id)
    }
    // Git lists no file for an empty folder, but one in the place of a file is in the way of every later change.
    const folder = folders.find(name => !FOLDER.test(name))
    if (folder !== undefined) {
        throw bad(`The change ${id} has a folder ${JSON.stringify(folder)}, where the format has none`, id, folder)
    }
    for (const [file, {after}] of files) {
        const isRecord = isIn(RECORDS, file)
        if (!isRecord && !isIn(CONFLICTS, file)) {
            throw bad(`The change ${id} alters ${JSON.stringify(file)}, which is neither a record nor a conflict entry`, id, file)
        }
        if (after === null && isRecord && kind !== 'merge') {
            throw bad(`The change ${id} removes the record ${file}`, path.posix.basename(file))
        }
    }
}

/** Reads every text of a record or entry that the changes brought, and returns the entries. */
async function readTexts(git: Git, changes: readonly LoggedChange[]): Promise<readonly ConflictEntry[]> {
    const texts = new Map<string, Entry>()
    for (const {files} of changes) {
        for (const [file, {after}] of files) {
            if (after !== null) {
                texts.set(`${after.mode} ${after.oid} ${file}`, after)
            }
        }
    }
    const conflicts: ConflictEntry[] = []
    for (const [entry, bytes] of await readObjects(git, [...texts.values()])) {
        if (isIn(RECORDS, entry.file)) {
            readEntry(RECORDS, entry, bytes)
        } else {
            conflicts.push(readEntry(CONFLICTS, entry, bytes))
        }
    }
    return conflicts
}

/** Does the work in parts, each with the samples it needs already read. */
async function withSamples<T>(git: Git, items: readonly T[], needs: (item: T) => readonly SampleAt[],
                              check: (item: T, sampleAt: SampleReader) => void): Promise<void> {
    for (let from = 0; from < items.length; from += AT_ONCE) {
        const part = items.slice(from, from + AT_ONCE)
        const sampleAt = await readSamples(git, part.flatMap(needs))
        part.forEach(item => check(item, sampleAt))
    }
}

interface NamedWrite extends SampleAt {
    readonly parent: ChangeId
    readonly field: Field
    readonly value: unknown
}

/**
 * Refuses an entry that says of a change that it made a write which it did not make. A merge would take such a write
 * for one that the other side has replaced, and drop it.
 */
async function checkNamedWrites(git: Git, entries: readonly ConflictEntry[], history: Parents): Promise<void> {
    const named = new Map<string, NamedWrite>()
    for (const entry of entries) {
        for (const field of FIELDS) {
            for (const {value, change} of entry[field] ?? []) {
                if (change === null) {
                    continue
                }
                const parents = history.get(change)
                if (parents === undefined) {
                    throw bad(`The conflict entry ${entry.id} names the change ${change}, which its history does not have`, entry.id)
                }
                if (parents.length !== 1) {
                    throw bad(`The conflict entry ${entry.id} names ${change}, which is no ordinary change and wrote nothing`, entry.id)
                }
                named.set(JSON.stringify([entry.id, field, change, value]),
                    {id: entry.id, at: change, parent: parents[0], field, value})
            }
        }
    }
    await withSamples(git, [...named.values()], ({id, at, parent}) => [{id, at}, {id, at: parent}],
        ({id, at, parent, field, value}, sampleAt) => {
            const after = sampleAt({id, at})
            // The writes of the field are asked for only if the change wrote it, so the sample is no copy then.
            const isWritten = after.records.has(id) && writtenFields(sampleAt({id, at: parent}), after, id).has(field)
            const writes: readonly Write<unknown>[] = isWritten ? readWrites(after).get(id)?.[field] ?? [] : []
            if (writes.length !== 1 || !isDeepStrictEqual(writes[0].value, value)) {
                throw bad(`The conflict entry ${id} says that ${at} wrote its ${field}, but it did not write that`, id)
            }
        })
}

/**
 * Refuses an ordinary change after which a field has several writes other than those it had before. Such a change can
 * only leave them as they are or replace them all by one of its own.
 */
async function checkKeptWrites(git: Git, changes: readonly LoggedChange[]): Promise<void> {
    const altered = changes.filter(({parents}) => parents.length === 1).flatMap(({id: at, parents: [parent], files}) =>
        [...files].filter(([file, {after}]) => after !== null && isIn(CONFLICTS, file))
            .map(([file]) => ({id: path.posix.basename(file), at, parent})))
    await withSamples(git, altered, ({id, at, parent}) => [{id, at}, {id, at: parent}], ({id, at, parent}, sampleAt) => {
        const [before, after] = [sampleAt({id, at: parent}), sampleAt({id, at})].map(({conflicts}) => conflicts.get(id))
        const field = FIELDS.find(name => (after?.[name]?.length ?? 0) > 1 && !isDeepStrictEqual(before?.[name], after?.[name]))
        if (field !== undefined) {
            throw bad(`The change ${at} gives ${id} several writes of its ${field} that it did not have before`, id)
        }
    })
}

/** What one change has of a sample: its writes, that it is only a copy, or nothing. */
function kindOf({records, conflicts}: Shown, id: SampleId): SampleWrites | 'copy' | null {
    if (conflicts.get(id)?.copyOf !== undefined) {
        return 'copy'
    }
    return records.has(id) ? readWrites({records, conflicts}).get(id) ?? null : null
}

function isAmong(write: Write<unknown>, field: Field, parents: readonly SampleWrites[]): boolean {
    // A lone write does not name its change, so one of the two may only have the value to compare.
    return parents.some(parent => parent[field].some(({value, change}) =>
        (change === null || write.change === null || change === write.change) && isDeepStrictEqual(value, write.value)))
}

interface MergedSample {
    readonly id: SampleId
    readonly merge: ChangeId
    readonly parents: readonly ChangeId[]
}

function checkMergedSample({id, merge, parents}: MergedSample, sampleAt: SampleReader): void {
    const after = sampleAt({id, at: merge})
    const now = kindOf(after, id)
    const before = parents.map(at => kindOf(sampleAt({id, at}), id))
    const real = before.flatMap(found => found === null || found === 'copy' ? [] : [found])
    if (now === null) {
        if (real.length > 0 || after.conflicts.has(id)) {
            throw bad(`The merge ${merge} lacks the sample ${id}`, id)
        }
    } else if (now === 'copy') {
        if (real.length > 0) {
            throw bad(`The merge ${merge} has ${id} as a copy, though it is a sample of its own`, id)
        }
    } else {
        const field = FIELDS.find(name => now[name].some(write => !isAmong(write, name, real)))
        if (field !== undefined) {
            throw bad(`The merge ${merge} has a ${field} for ${id} that neither of the two it merged has`, id)
        }
    }
}

/**
 * The samples whose file in one folder differs between a merge and its second parent, in a way that the filter of
 * git's diff names.
 */
async function differingFromSecond(git: Git, merges: readonly LoggedChange[], folder: string,
                                   filter: string): Promise<readonly MergedSample[]> {
    if (merges.length === 0) {
        return []
    }
    const parentsOf = new Map(merges.map(({id, parents}) => [id, parents]))
    const out = await git.run(['diff-tree', '--stdin', '-r', '-z', '--no-renames', '--name-only', `--diff-filter=${filter}`,
        '--', folder], merges.map(({id, parents}) => `${id} ${parents[1]}\n`))
    const found: MergedSample[] = []
    let merge: ChangeId = ''
    for (const part of out.toString().split('\0').filter(text => text !== '')) {
        if (parentsOf.has(part)) {
            merge = part
        } else {
            found.push({id: path.posix.basename(part), merge, parents: parentsOf.get(merge) ?? []})
        }
    }
    return found
}

/**
 * Refuses a merge that lost a sample, or has something that neither of its parents has.
 *
 * The samples that differ from the first parent are read, and of those that do not, the ones that could still break a
 * rule: a record that only the second parent has is missing, or an entry that the second parent has not may make a
 * copy of a sample that is real there. All else that equals the first parent has only what that has.
 *
 * What is not noticed: which of the two parents' writes a merge should have kept. It may leave out one of several
 * competing writes, bring back one that was replaced, or keep one parent's old value though only the other parent
 * changed that sample. To notice that, every merge would have to be worked out again.
 */
async function checkMerges(git: Git, changes: readonly LoggedChange[]): Promise<void> {
    const merges = changes.filter(({parents}) => parents.length === 2)
    const samples = new Map<string, MergedSample>()
    for (const {id: merge, parents, files} of merges) {
        for (const file of files.keys()) {
            const id = path.posix.basename(file)
            samples.set(`${merge} ${id}`, {id, merge, parents})
        }
    }
    const lost = await differingFromSecond(git, merges, RECORDS.folder, 'D')
    // Lower case leaves out those that are missing from the merge.
    const entries = await differingFromSecond(git, merges, CONFLICTS.folder, 'd')
    for (const sample of [...lost, ...entries]) {
        samples.set(`${sample.merge} ${sample.id}`, sample)
    }
    await withSamples(git, [...samples.values()],
        ({id, merge, parents}) => [merge, ...parents].map(at => ({id, at})), checkMergedSample)
}

/**
 * Refuses a library that is not what its own writes would show: moving forward to it would take it as it is, and with
 * it, say, two samples at one path.
 */
function checkShown(head: ChangeId, shown: Shown): void {
    const expected = show(readWrites(shown))
    const ids = new Set([...shown.records.keys(), ...expected.records.keys()])
    for (const id of ids) {
        if (!isDeepStrictEqual(shown.records.get(id), expected.records.get(id))
            || !isDeepStrictEqual(shown.conflicts.get(id), expected.conflicts.get(id))) {
            throw bad(`The sample ${id} is not shown after ${head} as its writes would have it`, id)
        }
    }
}

/**
 * Checks every change that `head` leads to and `known` does not. This is meant to stop what a faulty program on
 * another of the owner's machines made. Its cost depends on what the changes altered; only the head is read whole.
 */
export async function checkReceived(git: Git, known: readonly string[], head: ChangeId, history: Parents): Promise<void> {
    const changes = await changesSince(git, known, head, ['-t'])
    changes.forEach(checkChange)
    // From here on, the name of every file that a change altered is known to be that of a sample's.
    const entries = await readTexts(git, changes)
    await checkNamedWrites(git, entries, history)
    await checkKeptWrites(git, changes)
    await checkMerges(git, changes)
    checkShown(head, await readShown(git, head))
}
