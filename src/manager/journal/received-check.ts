import path from "node:path"
import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {changesSince, differingFromSecond, LoggedChange, Parents} from "@/manager/journal/altered-files"
import {dateOf, parseMeta} from "@/manager/journal/change-meta"
import {CONFLICTS, Entry, HOLDINGS, isIn, readEntry, readObjects, readShown, RECORDS} from "@/manager/journal/entries"
import {Git} from "@/manager/journal/git"
import {checkMergedRules} from "@/manager/journal/merged-rules-check"
import {ancestryOf} from "@/manager/journal/order"
import {KnownObjects, lookedUp, readSamples, SampleAt, SampleReader} from "@/manager/journal/sample-reader"
import {findMisshown} from "@/manager/merge/show"
import {ConflictEntry, Field, SampleWrites, ShownSamples, Write} from "@/manager/merge/types"
import {FIELDS, readWrites, writtenFields} from "@/manager/merge/writes"
import {ChangeId, ChangeMeta, SampleId} from "@/manager/types"

/** The folders of records and entries, and the two levels below each. */
const SAMPLE_FOLDER = /^(?:records|conflicts)(?:\/[0-9a-f]{2}){0,2}$/
/** How many samples are looked up at once, so that a history of many merges does not fill the memory. */
const AT_ONCE = 20_000

function bad(reason: string, ...details: readonly string[]): ManagerError {
    return new ManagerError('BAD_RECORD', reason, details)
}

/** Refuses a hold or release that does anything but write the rules of its own machine. They can be the same as before. */
function checkHolding({id, files, folders}: LoggedChange, {kind, machine}: ChangeMeta): void {
    const own = HOLDINGS.fileOf(machine)
    // Git lists no file for an empty folder, and one in the place of the rules is in the way of every later merge.
    const other = folders.find(name => name !== HOLDINGS.folder) ?? [...files.keys()].find(name => name !== own)
    if (other !== undefined) {
        throw bad(`The change ${id} is of kind ${kind}, so it may alter only the folders of its own machine, but it alters `
            + JSON.stringify(other), id, other)
    }
}

/** Refuses a change that is malformed in itself, whatever its files say. `isAfter` tells which changes its history has. */
function checkChange(change: LoggedChange, isAfter: (id: ChangeId, earlier: ChangeId) => boolean): void {
    const {id, parents, seconds, message, files, folders} = change
    const meta = parseMeta(id, message)
    const {kind} = meta
    dateOf(id, seconds)
    if (parents.length !== (kind === 'merge' ? 2 : 1)) {
        throw bad(`The change ${id} is of kind ${kind}, but was made from ${parents.length} others`, id)
    }
    // Whoever follows moves has to read it. A merge can bring one that was made apart, which does not help.
    if (meta.target !== undefined && !isAfter(id, meta.target)) {
        throw bad(`The change ${id} acts on ${meta.target}, which its history does not have`, id, meta.target)
    }
    if (kind === 'hold' || kind === 'release') {
        return checkHolding(change, meta)
    }
    const rules = [...files.keys()].find(file => isIn(HOLDINGS, file))
    if (rules !== undefined && kind !== 'merge') {
        throw bad(`The change ${id} is of kind ${kind}, but alters ${JSON.stringify(rules)}, as only a hold or a release may`, id, rules)
    }
    // Git lists no file for an empty folder, but one in the place of a file is in the way of every later change.
    const folder = folders.find(name => !SAMPLE_FOLDER.test(name) && !(kind === 'merge' && name === HOLDINGS.folder))
    if (folder !== undefined) {
        throw bad(`The change ${id} has a folder ${JSON.stringify(folder)}, where the format has none`, id, folder)
    }
    for (const [file, {after}] of files) {
        const isRecord = isIn(RECORDS, file)
        if (!isRecord && !isIn(CONFLICTS, file) && !isIn(HOLDINGS, file)) {
            throw bad(`The change ${id} alters ${JSON.stringify(file)}, which is no record, conflict entry or file of rules`, id, file)
        }
        if (after === null && isRecord && kind !== 'merge') {
            throw bad(`The change ${id} removes the record ${file}`, path.posix.basename(file))
        }
        if (isRecord && kind === 'resolve') {
            throw bad(`The change ${id} settles conflicts, but also alters the record ${file}`, path.posix.basename(file))
        }
    }
}

/** Reads every text that the changes brought, and returns the conflict entries. */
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
        } else if (isIn(HOLDINGS, entry.file)) {
            readEntry(HOLDINGS, entry, bytes)
        } else {
            conflicts.push(readEntry(CONFLICTS, entry, bytes))
        }
    }
    return conflicts
}

/** Does the work in parts, each with the samples it needs already read. */
async function withSamples<T>(git: Git, items: readonly T[], needs: (item: T) => readonly SampleAt[],
                              check: (item: T, sampleAt: SampleReader) => void,
                              known?: (items: readonly T[]) => KnownObjects): Promise<void> {
    for (let from = 0; from < items.length; from += AT_ONCE) {
        const part = items.slice(from, from + AT_ONCE)
        const sampleAt = await readSamples(git, part.flatMap(needs), known?.(part))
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
 * Refuses an ordinary change that gives a sample an entry which it cannot have: one without a record, one that makes a
 * copy of what was a sample of its own, or several writes of a field other than those it had before. Such a change
 * leaves every sample one, and can only leave the writes of a field as they are or replace them all by one of its own.
 */
async function checkAlteredEntries(git: Git, changes: readonly LoggedChange[]): Promise<void> {
    const altered = changes.filter(({parents}) => parents.length === 1).flatMap(({id: at, parents: [parent], files}) =>
        [...files].filter(([file, {after}]) => after !== null && isIn(CONFLICTS, file))
            .map(([file]) => ({id: path.posix.basename(file), at, parent})))
    await withSamples(git, altered, ({id, at, parent}) => [{id, at}, {id, at: parent}], ({id, at, parent}, sampleAt) => {
        const [before, after] = [sampleAt({id, at: parent}), sampleAt({id, at})]
        if (!after.records.has(id)) {
            throw bad(`The change ${at} has a conflict entry but no record for the sample ${id}`, id)
        }
        const [old, entry] = [before, after].map(({conflicts}) => conflicts.get(id))
        if (entry?.copyOf !== undefined && before.records.has(id) && old?.copyOf === undefined) {
            throw bad(`The change ${at} has ${id} as a copy, though it was a sample of its own`, id)
        }
        const field = FIELDS.find(name => (entry?.[name]?.length ?? 0) > 1 && !isDeepStrictEqual(old?.[name], entry?.[name]))
        if (field !== undefined) {
            throw bad(`The change ${at} gives ${id} several writes of its ${field} that it did not have before`, id)
        }
    })
}

/** What one change has of a sample: its writes, that it is only a copy, or nothing. */
function kindOf({records, conflicts}: ShownSamples, id: SampleId): SampleWrites | 'copy' | null {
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
 * What the log has told of merged samples already. It compares each merge with its first parent, so it names the objects
 * of both for a file that differs, and any other file is the same in both.
 */
function toldByLog(samples: readonly MergedSample[], merges: ReadonlyMap<ChangeId, LoggedChange>): KnownObjects {
    const known = new Map<string, string | null>()
    for (const {id, merge, parents: [first]} of samples) {
        const files = merges.get(merge)?.files
        if (files === undefined) {
            throw new Error(`The log does not tell of the merge ${merge}`)
        }
        for (const kind of [RECORDS, CONFLICTS]) {
            const [ours, before] = [merge, first].map(at => lookedUp(kind, {id, at}).oid)
            const altered = files.get(kind.fileOf(id))
            if (altered === undefined) {
                known.set(before, ours)
            } else {
                known.set(ours, altered.after?.oid ?? null)
                known.set(before, altered.before?.oid ?? null)
            }
        }
    }
    return known
}

/** A sample whose file in some folder is not the same in a merge as in its second parent. */
interface DifferingSample extends MergedSample {
    /** The file in the merge, which is of no use if it is missing there. */
    readonly entry: Entry
}

/** The samples whose file in one folder differs between a merge and its second parent, in a way that git's filter names. */
async function samplesNotAsInSecond(git: Git, merges: readonly LoggedChange[], folder: string,
                                    filter: string): Promise<readonly DifferingSample[]> {
    return (await differingFromSecond(git, merges, folder, filter))
        .map(({merge: {id: merge, parents}, entry}) => ({id: path.posix.basename(entry.file), merge, parents, entry}))
}

/**
 * The samples that are only copies in a merge, though its second parent has a record of them and another entry or none.
 * Merges that never went back to the other machine each have the same copies, which that one has nothing of. So each
 * text is read once, and of its samples only the records of the second parents are asked for.
 */
async function copiesKnownToSecond(git: Git, merges: readonly LoggedChange[]): Promise<readonly MergedSample[]> {
    // Lower case leaves out those that are missing from the merge.
    const differing = await samplesNotAsInSecond(git, merges, CONFLICTS.folder, 'd')
    const texts = new Map(differing.map(({entry}) => [`${entry.oid} ${entry.file}`, entry]))
    const copies = new Set<string>()
    for (const [entry, bytes] of await readObjects(git, [...texts.values()])) {
        if (readEntry(CONFLICTS, entry, bytes).copyOf !== undefined) {
            copies.add(`${entry.oid} ${entry.file}`)
        }
    }
    const asked = differing.filter(({entry}) => copies.has(`${entry.oid} ${entry.file}`))
    const known: MergedSample[] = []
    for (let from = 0; from < asked.length; from += AT_ONCE) {
        const part = asked.slice(from, from + AT_ONCE)
        const out = await git.run(['cat-file', '--batch-check'],
            part.map(({id, parents}) => `${lookedUp(RECORDS, {id, at: parents[1]}).oid}\n`))
        const lines = out.toString().split('\n')
        known.push(...part.filter((_, index) => !lines[index].endsWith(' missing')))
    }
    return known
}

/**
 * Refuses a merge that lost a sample, or has something that neither of its parents has.
 *
 * The samples that differ from the first parent are read, and of those that do not, the ones that could still break a
 * rule: a record that only the second parent has is missing, or an entry that the second parent has not makes a copy
 * of a sample that is real there. All else that equals the first parent has only what that has.
 *
 * What is not noticed: which of the two parents' writes a merge should have kept. It may leave out one of several
 * competing writes, bring back one that was replaced, or keep one parent's old value though only the other parent
 * changed that sample. To notice that, every merge would have to be worked out again.
 */
async function checkMerges(git: Git, changes: readonly LoggedChange[]): Promise<void> {
    const merges = changes.filter(({parents}) => parents.length === 2)
    const samples = new Map<string, MergedSample>()
    for (const {id: merge, parents, files} of merges) {
        for (const file of [...files.keys()].filter(name => !isIn(HOLDINGS, name))) {
            const id = path.posix.basename(file)
            samples.set(`${merge} ${id}`, {id, merge, parents})
        }
    }
    const byId = new Map(merges.map(merge => [merge.id, merge]))
    const lost = await samplesNotAsInSecond(git, merges, RECORDS.folder, 'D')
    for (const sample of [...lost, ...await copiesKnownToSecond(git, merges)]) {
        samples.set(`${sample.merge} ${sample.id}`, sample)
    }
    await withSamples(git, [...samples.values()],
        ({id, merge, parents}) => [merge, ...parents].map(at => ({id, at})), checkMergedSample,
        part => toldByLog(part, byId))
}

/**
 * Refuses a library that is not what its own writes would show: moving forward to it would take it as it is, and with
 * it, say, two samples at one path.
 */
function checkShown(head: ChangeId, shown: ShownSamples): void {
    const [wrong] = findMisshown(shown)
    if (wrong !== undefined) {
        throw bad(`The sample ${wrong.id} is not shown after ${head} as its writes would have it`, wrong.id)
    }
}

/**
 * Checks every change that `head` leads to and `known` does not. This is meant to stop what a faulty program made, on
 * another of the owner's machines or on this one. `history` is all that `head` leads to. The cost depends on what the
 * changes altered; only with 'whole-library' is the head read whole, and compared with its own writes.
 */
export async function checkReceived(git: Git, known: readonly string[], head: ChangeId, history: Parents,
                                    scope: 'changes' | 'whole-library'): Promise<void> {
    const changes = await changesSince(git, known, head, ['-t'])
    const isAfter = ancestryOf(history)
    changes.forEach(change => checkChange(change, isAfter))
    // From here on, the name of every file that a change altered is known to be that of a sample's or a machine's.
    const entries = await readTexts(git, changes)
    await checkNamedWrites(git, entries, history)
    await checkAlteredEntries(git, changes)
    await checkMerges(git, changes)
    await checkMergedRules(git, changes, head, history)
    if (scope === 'whole-library') {
        checkShown(head, await readShown(git, head))
    }
}
