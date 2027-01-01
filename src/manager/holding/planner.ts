/** Plans for `hold` and `release`. Neither alters a sample: they only write which folders this machine holds. */
import path from "node:path"
import {shellWord} from "@/manager/addresses"
import {ManagerError} from "@/manager/errors"
import {comingOrGoing, Part, partWith, recordsHere} from "@/manager/holding/part"
import {onlyHeld, Rules, sameRules, withHeld} from "@/manager/holding/rules"
import {WrittenRules} from "@/manager/journal/written-rules"
import {ShownDelta} from "@/manager/merge/types"
import {isUnder, pathKey, toLibraryPath} from "@/manager/paths"
import {assemblePlan, DraftPlan, OperationOf, PlanInput, samples} from "@/manager/planner"
import {LibraryPath, Operation, SampleId, SampleRecord} from "@/manager/types"
import {requireNoEdits} from "@/manager/unrecorded"

export type Holding = OperationOf<'hold'> | OperationOf<'release'>

/** The library that a hold or release is about. */
export interface HeldLibrary {
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    /** What belongs on this machine now. */
    readonly part: Part
    readonly isArchive: boolean
    /** The sample folder. */
    readonly folder: string
}

const NAMED = 3
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f]/

export const isHolding = (operation: Operation): operation is Holding => operation.kind === 'hold' || operation.kind === 'release'

/** A text that ends with commands as they are to be typed, which `lead` is about. */
export const withCommands = (text: string, lead: string, commands: readonly string[]): string =>
    // Such a character is never printed as it is, so what is shown would name something else.
    commands.some(command => UNPRINTABLE.test(command)) ? `${text}. The command to type instead cannot be shown, as a name in it has a character that cannot be printed`
        : `${text}. ${lead}: ${commands.join(', and then: ')}`

/** What to type for some folders. `wordFor` gives the word for one. */
export function commandFor(kind: Holding['kind'], folders: readonly LibraryPath[], wordFor: (folder: LibraryPath) => string, isOnly = false): string {
    return ['sample-library', kind, ...isOnly ? ['--only'] : [], ...folders.map(folder => shellWord(wordFor(folder)))].join(' ')
}

/** Whole paths mean the same wherever they are typed. */
export const wholePath = (library: string) => (folder: LibraryPath): string => path.join(library, folder)

/** Refuses the role of an archive to a machine with rules. */
export function requireNoRules({rules, isUnsettled}: Part, folder: string): void {
    if (rules.length > 0 || isUnsettled) {
        throw new ManagerError('ARCHIVE_HOLDS_ALL', withCommands(`An archive keeps everything, but ${rules.length > 0 ? 'this machine does not hold all folders'
            : 'choices of folders from before and after this machine was put back from a backup stand side by side here'}`,
            'To hold all of them, after which it can become an archive, type', [commandFor('hold', [''], wholePath(folder))]))
    }
}

/**
 * A folder that was named, as the library spells it by a sample in it or a rule about it. If the name is that of a sample, that is
 * `single`, and `name` is the folder around it.
 */
export function findFolder(wanted: LibraryPath, live: readonly SampleRecord[], rules: Rules):
    {readonly name: LibraryPath; readonly single: LibraryPath | null} {
    // A folder that a rule is about can lose its samples, and the rule has to go then too.
    const ruled = rules.find(({folder}) => folder !== '' && isUnder(folder, wanted))?.folder
    const found = live.find(record => isUnder(record.path, wanted))?.path ?? ruled
    if (found === undefined) {
        throw new ManagerError('NOT_FOUND', `The library has no folder ${JSON.stringify(wanted)} with samples in it`, [wanted])
    }
    const names = found.split('/')
    return ruled === undefined && pathKey(found) === pathKey(wanted) ? {name: names.slice(0, -1).join('/'), single: found}
        : {name: names.slice(0, wanted.split('/').length).join('/'), single: null}
}

/** The folders of an operation, as the library spells them; '' is all of it. Refuses what is no folder of the library. */
function foldersOf(operation: Holding, {records, part, folder: library}: HeldLibrary): readonly LibraryPath[] {
    if (operation.folders.length === 0) {
        throw new ManagerError('BAD_PATH', `Name the folders to ${operation.kind}`)
    }
    const live = [...records.values()].filter(({deleted}) => !deleted)
    const single: LibraryPath[] = []
    const folders = operation.folders.map(typed => {
        const wanted = typed === '' ? '' : toLibraryPath(typed)
        if (wanted === '') {
            return ''
        }
        const found = findFolder(wanted, live, part.rules)
        if (found.single !== null) {
            single.push(found.single)
        }
        return found.name
    })
    if (single.length > 0) {
        const command = commandFor(operation.kind, [...new Set(folders)], wholePath(library), operation.kind === 'hold' && operation.only)
        throw new ManagerError('BAD_PATH', withCommands(`Only whole folders can be held or released, and not a single sample: ${
            single.map(name => JSON.stringify(name)).join(', ')}`, `To do it with ${folders.includes('') ? 'the whole library, as there is no other folder around it'
            : 'the folder around it'}, type`, [command]), single)
    }
    return folders
}

/** The rules that the operation leaves, and its folders. Refuses it on an archive, and for what is no folder of the library. */
export function rulesAfter(operation: Holding, library: HeldLibrary): {readonly rules: Rules; readonly folders: readonly LibraryPath[]} {
    if (library.isArchive) {
        throw new ManagerError('ARCHIVE_HOLDS_ALL', 'This machine is an archive, which keeps everything, so no folder can be held or released apart. '
            + 'To take that role away, type: sample-library machine --no-archive')
    }
    const folders = [...new Set(foldersOf(operation, library))]
    const rules = operation.kind === 'hold' && operation.only ? onlyHeld(folders)
        : withHeld(library.part.rules, folders, operation.kind === 'hold')
    return {rules, folders}
}

export function summaryOf(operation: Holding, folders: readonly LibraryPath[], count: number): string {
    const verb = operation.kind === 'release' ? 'Release' : operation.only ? 'Hold only' : 'Hold'
    const names = folders.slice(0, NAMED).map(folder => folder === '' ? 'the whole library' : folder)
    const more = folders.length > NAMED ? ` and ${folders.length - NAMED} more` : ''
    return `${verb} ${names.join(', ')}${more} (${samples(count)})`
}

export function planHolding(operation: Holding, input: PlanInput, library: HeldLibrary): DraftPlan {
    const {records, part} = library
    const {rules, folders} = rulesAfter(operation, library)
    // Where rules stand side by side, the same written once more settles that.
    if (sameRules(rules, part.rules) && !part.isUnsettled) {
        throw new ManagerError('NOTHING_TO_DO', operation.kind === 'release' ? 'This machine has released all of that already'
            : operation.only ? 'This machine holds just that already' : 'This machine holds all of that already')
    }
    const [before, after] = [recordsHere(part, records), recordsHere(partWith(rules), records)]
    requireNoEdits(input.scan, new Set([...before.keys()].filter(id => !after.has(id))))
    const altered = comingOrGoing(before, after).length
    return assemblePlan(operation, input, {kind: operation.kind, summary: summaryOf(operation, folders, altered), altered})
}

/**
 * What to record for the operation, and how many samples begin or cease to belong here by it. `written` are the rules of the machine as
 * the journal has them at the head.
 */
export function holdingDelta(operation: Holding, machine: string, library: HeldLibrary, written: readonly WrittenRules[]):
    {readonly delta: ShownDelta; readonly affected: number} {
    const {records, part} = library
    const {rules} = rulesAfter(operation, library)
    // The first of them is in the file. Without any there is none to remove, and then the change alone tells that all is held.
    const hasFile = written.length > 0 && written[0].rules.length > 0
    return {
        delta: {records: [], conflicts: new Map(), holdings: new Map(rules.length > 0 ? [[machine, rules]] : hasFile ? [[machine, null]] : [])},
        affected: comingOrGoing(recordsHere(part, records), recordsHere(partWith(rules), records)).length,
    }
}
