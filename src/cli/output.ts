/** How results are put into words, or into JSON. */
import path from "node:path"
import {isDeepStrictEqual} from "node:util"
import {quoted} from "@/cli/args"
import {Surroundings} from "@/cli/conflict-choices"
import {conflictGroups, conflictLines} from "@/cli/conflict-lines"
import {leavingLines, notHeldLines, unsettledLines} from "@/cli/holding-lines"
import {inTheWayGroup} from "@/cli/in-the-way-lines"
import {plain} from "@/cli/plain"
import {sharingLines} from "@/cli/sync-lines"
import {uncertainGroup} from "@/cli/uncertain-lines"
import {CheckReport} from "@/manager/check"
import {lastSeen} from "@/manager/deltas"
import {LibraryStatus} from "@/manager/library-status"
import {isUnder} from "@/manager/paths"
import {conflictCount} from "@/manager/planner"
import {ApplyResult} from "@/manager/sample-library"
import {sizeText} from "@/manager/sizes"
import {isOnList, skippedText} from "@/manager/skipped-files"
import {Change, ChangeId, LibraryPath, Plan, RecordDelta, SampleId, Skip, SkippedMetadata} from "@/manager/types"
import {hiddenBy, Unreadable} from "@/manager/unreadable"

const PREVIEWED = 20

/** JSON.stringify leaves DEL and the C1 codes as they are, and a terminal would act on them. */
export function toJson(value: unknown): string {
    return JSON.stringify(value).replace(/[\u007f-\u009f]/g,
        code => `\\u${code.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function short(id: ChangeId): string {
    return id.slice(0, 10)
}

export function localTime(date: Date): string {
    const two = (n: number): string => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} `
        + `${two(date.getHours())}:${two(date.getMinutes())}`
}

export function count(n: number): string {
    return `${n} ${n === 1 ? 'sample' : 'samples'}`
}

/** `where` tells after the last line where all of them are. */
function shortened(lines: readonly string[], where = ''): string[] {
    const rest = lines.length - PREVIEWED
    return rest > 0 ? [...lines.slice(0, PREVIEWED), `and ${rest} more${where}`] : [...lines]
}

/** What is only told if there is something to tell. */
export const noteLines = (note: string | null): string[] => note === null ? [] : [note]


/** A titled list, or nothing at all when it is empty. */
export function group(title: string, items: readonly string[], isShortened = false): string[] {
    return items.length === 0 ? []
        : [`${title} (${items.length}):`, ...(isShortened ? shortened(items) : items).map(item => `  ${item}`)]
}

/** What of other programs was skipped. `more` follows the number of files. */
export const skippedLines = ({metadataFiles, unreadableMetadataFolders}: SkippedMetadata, more = ''): string[] => [
    ...metadataFiles === 0 ? [] : [`${skippedText(metadataFiles)}.${more}`],
    ...group('Folders of other programs that were skipped, but cannot be read, so it is not known what is in them', unreadableMetadataFolders),
]

const PATHS = new Intl.Collator('en', {numeric: true})

/** By path, with numbers in names by their value: kick 2 before kick 10. */
function sorted<T>(items: readonly T[], pathOf: (item: T) => LibraryPath): T[] {
    return [...items].sort((a, b) => PATHS.compare(pathOf(a), pathOf(b)))
}

/** Where the sample of a delta was, which is where the owner knows it. */
const wasAt = (delta: RecordDelta): LibraryPath => (delta.before ?? lastSeen(delta)).path

export function deltaLine({before, after}: RecordDelta): string {
    if (after === null) {
        return `drop the conflict copy ${before.path}`
    }
    if (before === null) {
        return `add ${after.path}`
    }
    if (after.deleted && !before.deleted) {
        return `delete ${before.path}`
    }
    const words: string[] = []
    if (before.deleted && !after.deleted) {
        words.push(`restore ${after.path}`)
    } else if (before.path !== after.path) {
        words.push(`move ${before.path} -> ${after.path}`)
    }
    if (before.content.hash !== after.content.hash) {
        words.push(`change the audio of ${after.path}`)
    }
    return words.join(', ') || `keep ${after.path}`
}

/** One line for each sample the plan would change. `known` are the samples the library has now. */
export function planLines({deltas, ingests, operation}: Plan, known: ReadonlySet<SampleId>, folder: string): string[] {
    const taken = sorted(ingests, ingest => ingest.record.path).map(({source, record}) => {
        if (known.has(record.id)) {
            return `record the new version of ${record.path}`
        }
        // A recorded file can get another name than it has, to leave the sample it was made from alone.
        const file = path.relative(folder, source).normalize('NFC')
        return operation.kind === 'record' && file !== record.path
            ? `add ${record.path} (from ${file})` : `add ${record.path}`
    })
    return [...sorted(deltas, wasAt).map(deltaLine), ...taken]
}

const REASONS: Record<Skip['reason'], string> = {
    'changed-since': 'a later change altered it, so that part was left as it is now',
    'path-taken': 'another file is in the way',
    unreadable: 'it cannot be read, or is in a folder that cannot; make that readable',
    'sample-there': 'the library has a sample of its own there; give your file another name and record it under that, and the '
        + 'sample is put in its place',
    'sample-not-held': 'the library has a sample of its own there, which this machine does not hold; what to do with your file is told by: '
        + 'sample-library status',
    'still-changing': 'it was written moments ago and may still be being written; try again shortly',
}

/** Recording such a file under another name is only offered where that is not refused. */
const SKIPPED_THERE = 'the library has a sample there, and does not take in files with such names, which other programs leave; move it '
    + 'elsewhere, and the sample is put in its place by the next sync or change'

function skipLines(skipped: readonly Skip[]): string[] {
    return sorted(skipped, skip => skip.path).map(({path: name, reason}) =>
        `${name}: ${reason === 'sample-there' && isOnList(name, true) ? SKIPPED_THERE : REASONS[reason]}`)
}

export function previewLines(lines: readonly string[], skipped: readonly Skip[]): string[] {
    return [...shortened(lines).map(line => `  ${line}`), ...group('Would be left out', skipLines(skipped), true)]
}

/** The list that this rests on is from the last sync with each archive, which goes by the names and sizes of its stored files. */
const ARCHIVE_HAS = 'The audio of these is not on this machine, but an archive said at the last sync with it that it has it. The next sync that '
    + 'reaches it puts them in place; until then their place in the folder stays as it is: sample-library sync'

/** What only an archive has, of a plan and of what came of it. */
export const toFetchLines = ({toFetch}: Pick<ApplyResult, 'toFetch'>): string[] => group(ARCHIVE_HAS, toFetch, true)

/**
 * `told` is the plan whose samples to be fetched were listed already. `settled` is how many conflicts the change settled. What a hold or
 * release records need not affect a sample.
 */
export function resultLines(result: ApplyResult, told: Pick<Plan, 'toFetch'>, settled = 0, isRecorded = result.affected > 0): string[] {
    const {change, affected, skipped, kept, missing} = result
    return [
        settled > 0 ? `Done: change ${short(change)}, ${conflictCount(settled)} settled.`
            : !isRecorded ? 'Nothing was changed.' : `Done: change ${short(change)}, ${count(affected)}.`,
        ...group('Left out', skipLines(skipped)),
        ...group('Left as they were in the folder: another file or an edit is there, the file is locked, in a '
            + 'read-only folder or cannot be read, or the path is too long for this disk (see status)', kept),
        ...group('The stored audio is missing, so these were not written (see check)', missing),
        ...isDeepStrictEqual(told.toFetch, result.toFetch) ? [] : toFetchLines(result),
    ]
}

const EDITED = 'Edited but not recorded; run: sample-library record'
const ABSENT = 'Missing from the folder; they are still in the library, and the next change puts them back '
    + '(to delete one, use sample-library rm)'

const LOST = 'Missing from the folder, and cannot be put back, as their stored audio is missing or damaged; they are still in the '
    + 'library, without their audio'

const WAITING = 'Not up to date in the folder. Another file is in the way (record or move it; one that another program left can only be moved), the file is locked or '
    + 'its folder read-only (unlock it), its file cannot be read, or the audio is missing (run: sample-library check). The next change '
    + 'tries again'
const BEHIND = 'Not up to date in the folder, as there is a file or folder that cannot be read at their path or above it. The '
    + 'first change once that can be read, or is gone, puts them in place, unless a file of yours is there then (see status)'
const LAST_COPIES = 'Deleted from the library, or not held on this machine, but the stored audio is lost, so each of these files may be the only '
    + 'copy and stays; move it out of the folder to keep it, or delete it yourself'

const TOO_LONG = 'Their path is too long for this disk, so these samples are in the library, but not in the folder under that '
    + 'path; a file that a sample already had stays where it was, unless another machine edited its audio too: then the old file '
    + 'is gone, and its audio is in the store. Give them shorter paths, or move the library folder to a place with a shorter path'

const CLOSED_FILES = 'Cannot be read, so nobody can tell whether they were edited; make them readable or move them out of the '
    + 'library folder. Until then nothing touches them, and their samples cannot be deleted or replaced'
const CLOSED_FOLDERS = 'Folders that cannot be read, so it is not known which files are in them; make them readable. Until then '
    + 'nothing touches what may be in them, and the samples there cannot be deleted or replaced'
const OUT_OF_REACH = 'Cannot be read, as their whole path is too long for this disk; give the folders that they are in shorter '
    + 'names, or move the library folder to a place with a shorter path. Until then nothing touches them, and their samples '
    + 'cannot be deleted or replaced'

function unreadableGroups(unreadable: readonly Unreadable[]): string[] {
    const named = (isWanted: (each: Unreadable) => boolean): string[] =>
        unreadable.filter(isWanted).map(each => each.path === '.' ? '. (the library folder itself)' : each.path)
    return [
        ...group(CLOSED_FILES, named(({kind, isTooLong}) => kind === 'file' && !isTooLong), true),
        ...group(CLOSED_FOLDERS, named(({kind, isTooLong}) => kind === 'folder' && !isTooLong), true),
        ...group(OUT_OF_REACH, named(({isTooLong}) => isTooLong), true),
    ]
}

/** Samples whose path the disk cannot hold, and what to type about one. */
function tooLongGroup(names: readonly LibraryPath[], typed: (file: LibraryPath) => string): string[] {
    // A name with control characters is not printed as it is, so a command with it would name something else.
    const example = names.find(name => plain(name) === name)
    return [
        ...group(TOO_LONG, names, true),
        ...example === undefined ? [] : [`    To give one a shorter path, type for example: sample-library mv ${typed(example)} <shorter path>`],
    ]
}

const PENDING = 'A change is not finished in the folder yet. Files that are on their way are in none of the lists below, and '
    + 'their samples may be told as not up to date. To finish the change without recording anything, type: '
    + 'sample-library record --dry-run (it may say that there is nothing to record). Then look at the status again. The next '
    + 'add, mv, rm, record, import, undo, redo, resolve, hold, release or sync finishes it too'

const UPDATING = 'Another command is changing the folder right now, so the lists below can name its files as new, edited, missing '
    + 'or not up to date though they are only on their way. Look at the status again when that command is done'

/** `around` is needed only if there are conflicts, and `typed` gives a path as it is to be typed after a command. */
export function statusLines(folder: string, status: LibraryStatus, around: Omit<Surroundings, 'scan'>,
    typed: (file: LibraryPath) => string): string[] {
    const {samples, bytes, pending, updating, waiting, tooLong, inTheWay, lastCopies, conflicts, scan, sharing} = status
    const {edited, unknown, missing, unsupported, unreadable} = scan
    const changed = edited.map(edit => edit.path)
    // Each file is told of once, by the group that says most about it.
    const theirPlaces = new Set(inTheWay.flatMap(({samples: names}) => names))
    const gone = missing.filter(name => !theirPlaces.has(name) && !unsupported.some(other => isUnder(name, other)))
    const isInTheWay = new Set(inTheWay.map(file => file.path))
    // Told of below, with what gets their audio.
    const isLate = new Set(sharing.machines.length === 0 ? [] : sharing.missing)
    const explained = [...changed, ...unknown, ...gone, ...unsupported]
    const isHidden = hiddenBy(unreadable)
    const isTooLong = new Set(tooLong)
    const behind = waiting.filter(name => !isTooLong.has(name) && !isLate.has(name) && !theirPlaces.has(name) && !isHidden(name)
        && !explained.some(other => isUnder(name, other)))
    const found = [
        ...group(EDITED, edited.filter(({base}) => !base.uncertain).map(edit => edit.path), true),
        ...uncertainGroup(folder, edited.filter(({base}) => base.uncertain)),
        ...group('New files, not yet in the library; run: sample-library record (to move or rename a sample, '
            + 'use sample-library mv, not the Finder)', unknown.filter(name => !isInTheWay.has(name)), true),
        ...inTheWayGroup(folder, inTheWay, scan),
        ...group(ABSENT, gone, true),
        ...group('Cannot be stored (links, special files, or names that are too long or unusable); rename or remove them',
            unsupported, true),
        ...unreadableGroups(unreadable),
        ...tooLongGroup(tooLong, typed),
        ...group(WAITING, behind, true),
        ...group(LAST_COPIES, lastCopies, true),
    ]
    return [
        `Library: ${folder}`,
        `${count(samples)}, ${sizeText(bytes)}`,
        ...notHeldLines(status),
        ...unsettledLines(status),
        ...leavingLines(sharing),
        ...updating ? [UPDATING] : pending ? [PENDING] : [],
        ...found.length === 0 ? ['Nothing unrecorded.'] : found,
        ...conflictGroups(conflicts, {...around, scan}, typed),
        ...sharingLines(sharing),
    ]
}

/** What `init` did not take in. */
export function leftOutLines(names: readonly string[]): string[] {
    return group('Left where they are, but not in the library, as their names are too long; give them shorter ones, then run: '
        + 'sample-library record', names)
}

const OLD_AWAY = 'Only for your information: audio of older versions or deleted samples that is not on this machine, as only an '
    + 'archive keeps it all; to fetch it, run: sample-library sync --all-versions'
const OLD_LOST = 'Audio of older versions or deleted samples that is not on this machine, so undo and restore cannot bring it back. If '
    + 'another machine has it, connect that and run: sample-library sync --all-versions'

/** What else it takes to get the audio of these samples with `import`, which goes by content and not by name. */
export function skippedByImport(samples: readonly LibraryPath[]): string[] {
    const example = samples.find(name => isOnList(name, true))
    return example === undefined ? [] : [`  An import skips files with names that other programs use, such as ${example}. To take the audio of one from an `
        + 'older copy, first give the file there another name, such as one that ends in .wav, in a folder with another name too if need be. Only the audio counts']
}

const DAMAGED = 'Stored audio that is damaged or unreadable; to fetch it from a connected machine that has it, run: sample-library sync; to '
    + 'take it from an older copy of the samples instead, run: sample-library import <old folder>'

export function checkLines(report: CheckReport): string[] {
    const {
        ok, needsEveryVersion, machines, damagedList, archivedLists, missing, awaited, oldVersions, damaged, affected, toFetch, journal, mismatched, edited, absent, waiting, tooLong, lastCopies, unreadable, sharesBlocks,
    } = report
    const isAsRecorded = edited.length + absent.length + waiting.length === 0
    const isTooLong = new Set(tooLong)
    const isLost = new Set(affected)
    // The next change does not put one back whose path is too long, or whose audio is not there.
    const [isAwaited, isToFetch] = [new Set(awaited), new Set(toFetch)]
    const gone = absent.filter(name => !isTooLong.has(name) && !isToFetch.has(name))
    const told = new Set([...edited, ...absent, ...tooLong, ...toFetch])
    const isHidden = hiddenBy(unreadable.map(name => ({path: name})))
    // One without its audio does not come back when the file can be read.
    const isBehind = (name: LibraryPath): boolean => isHidden(name) !== undefined && !isLost.has(name)
    const late = waiting.filter(name => !told.has(name))
    const headline = !ok ? 'Problems were found.'
        : isAsRecorded ? 'Everything is in order.' : 'The stored audio and the history are in order.'
    return [
        headline,
        ...toFetchLines(report),
        ...group('Stored audio that is missing', missing.filter(hash => !isAwaited.has(hash))),
        ...group(DAMAGED, damaged),
        ...group('Samples affected by that', affected.filter(name => !isToFetch.has(name))),
        ...skippedByImport(damaged.length === 0 ? [] : affected),
        ...group(needsEveryVersion ? OLD_LOST : OLD_AWAY, oldVersions, !needsEveryVersion),
        ...group('Problems in the history', journal),
        ...group('Problems with the list of other machines', machines),
        ...group('Samples that are not shown as the history says they should be', mismatched),
        ...group('Could not be read in the folder, so nobody can tell whether they were edited (see status)', unreadable),
        ...group(ABSENT, gone.filter(name => !isLost.has(name)), true),
        ...group(LOST, gone.filter(name => isLost.has(name)), true),
        ...group(EDITED, edited, true),
        ...tooLongGroup(tooLong, quoted),
        ...group(BEHIND, late.filter(isBehind), true),
        ...group(WAITING, late.filter(name => !isBehind(name)), true),
        ...group(LAST_COPIES, lastCopies, true),
        ...archivedLists,
        ...noteLines(damagedList),
        ...sharesBlocks ? [] : ['The disk does not share space between copies.'],
    ]
}

/** The history has only the ID of the machine that a merge is about, and nobody knows that. */
function summaryOf({summary, fromName}: Change): string {
    return fromName === undefined ? summary : `${summary}: ${fromName}`
}

/** With the conflicts that the change settled under it. */
export function changeLines(change: Change): string[] {
    const {id, at, settled = []} = change
    return [
        `${short(id)}  ${localTime(at)}  ${summaryOf(change)}`,
        ...shortened(conflictLines(settled), `; see: sample-library show ${short(id)}`).map(line => `  ${line}`),
    ]
}

export function showLines(change: Change, deltas: readonly RecordDelta[]): string[] {
    return [
        `change ${short(change.id)}`, `date ${localTime(change.at)}`, `machine ${change.machineName}`, summaryOf(change),
        ...change.target === undefined ? [] : [`reverses ${short(change.target)}`],
        '', ...conflictLines(change.settled ?? []), ...sorted(deltas, wasAt).map(deltaLine),
    ]
}
