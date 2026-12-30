/** What the words on the command line mean. Reading them uses no library. */
import {Stats} from "node:fs"
import {realpath, stat} from "node:fs/promises"
import path from "node:path"
import yargs, {Options} from "yargs"
import {ManagerError} from "@/manager/errors"
import {isDenied} from "@/manager/files"
import {statsIfAny} from "@/manager/layout"
import {Change, ChangeId, LibraryPath} from "@/manager/types"

/** The command line was not understood, so nothing was done. */
export class UsageError extends Error {
}

const OPTIONS = {
    'yes': {type: 'boolean', describe: 'go ahead without asking'},
    'dry-run': {type: 'boolean', describe: 'show what would happen and change nothing'},
    'json': {type: 'boolean', describe: 'print one JSON value instead of text'},
    'help': {type: 'boolean', describe: 'show help'},
    'version': {type: 'boolean', describe: 'show the version'},
    'name': {type: 'string', requiresArg: true, describe: 'what to call this machine (default: its host name)'},
    'accept-double-space': {type: 'boolean', describe: 'go on although samples will take twice their space'},
    'into': {type: 'string', requiresArg: true, describe: 'library folder to add to (default: the top)'},
    'since': {type: 'string', requiresArg: true, describe: 'from this day (2026-03-05) or moment on'},
    'until': {type: 'string', requiresArg: true, describe: 'up to and including this day, or before this moment'},
    'limit': {type: 'string', requiresArg: true, describe: 'at most this many changes'},
    'machine': {type: 'string', requiresArg: true, describe: 'only changes made on this machine, by its name or ID'},
    'at': {type: 'string', requiresArg: true, describe: 'the change to rebuild the library as of'},
    'to': {type: 'string', requiresArg: true, describe: 'new or empty folder to write to'},
    'audio-from': {type: 'string', requiresArg: true, describe: 'older copy of the samples to take audio from; it is only read'},
    'archive': {type: 'boolean', describe: 'mark this machine to keep every version of all audio'},
    'no-archive': {type: 'boolean', describe: 'take that mark away'},
    'hold': {type: 'string', requiresArg: true, describe: 'folder of the library to have on this machine; can be given several times (default: all)'},
    'only': {type: 'boolean', describe: 'hold these folders and no others'},
    'all-versions': {type: 'boolean', describe: 'also fetch the audio of replaced versions and deleted samples, of the folders that this machine holds'},
    'moved': {type: 'string', requiresArg: true, describe: 'move the samples to where their files are in this folder of the older copy; can be given several times'},
    'copies': {type: 'string', requiresArg: true, describe: 'add the files in this folder as further samples; with --moved, those that no sample can move to'},
    'leave': {type: 'string', requiresArg: true, describe: 'leave the library as it is for this folder; with --moved, for the files that no sample can move to'},
    'program': {type: 'string', requiresArg: true, describe: 'command that starts sample-library there (default: sample-library)'},
} as const satisfies Record<string, Options>

type OptionName = keyof typeof OPTIONS

const GLOBAL: readonly OptionName[] = ['yes', 'dry-run', 'json', 'help', 'version']

export interface Command {
    readonly name: string
    readonly usage: string
    readonly describe: string
    /** How many arguments it takes. */
    readonly min: number
    readonly max: number
    readonly options: readonly OptionName[]
}

function command(usage: string, describe: string, min: number, max: number, ...options: OptionName[]): Command {
    return {name: usage.split(' ')[0], usage, describe, min, max, options}
}

export const COMMANDS: readonly Command[] = [
    command('init <folder>', 'Make a library from an existing folder', 1, 1, 'name', 'accept-double-space'),
    command('join <address> --to <folder> [--hold <folder>]..', 'Become a member of the library that another machine has, in a new folder', 1, 1, 'to', 'hold', 'audio-from',
        'program', 'name', 'accept-double-space'),
    command('import <folder>', 'Compare an older copy of the samples with the library, and take in what that lacks', 1, 1, 'moved', 'copies', 'leave'),
    command('add <files..>', 'Copy files or folders into the library', 1, Infinity, 'into'),
    command('mv <from> <to>', 'Move or rename; <to> is the whole new path', 2, 2),
    command('rm <path>', 'Delete a sample or a folder', 1, 1),
    command('record [paths..]', 'Record files edited or created in the library folder', 0, Infinity),
    command('status', 'Show what is not recorded, conflicts between machines, and anything wrong', 0, 0),
    command('ls [path]', 'List samples', 0, 1),
    command('find <text>', 'List samples whose path contains the text', 1, 1),
    command('log [path]', 'Show the history, newest first', 0, 1, 'since', 'until', 'limit', 'machine'),
    command('show <change>', 'Show what a change did', 1, 1),
    command('undo <change> [path]', 'Reverse a change, or its part under a path', 1, 2),
    command('redo <change> [path]', 'Reapply an undone change', 1, 2),
    command('resolve <path>', 'Accept what is shown where machines changed the same thing; this cannot be undone', 1, 1),
    command('hold [folders..]', 'Have these folders of the library on this machine; without folders, show which it has', 0, Infinity, 'only'),
    command('release <folders..>', 'Take these folders out of the library folder of this machine; they stay in the library', 1, Infinity),
    command('machine', "Show this machine's name, ID and role, or set the role", 0, 0, 'archive', 'no-archive'),
    command('connect <address>', 'Get to know another machine of this library, by its name in your SSH config', 1, 1, 'program'),
    command('disconnect <machine>', 'Forget another machine; what came from it stays', 1, 1),
    command('sync [machines..]', 'Exchange changes and audio with the machines that you connected, or only with these', 0, Infinity,
        'all-versions'),
    command('restore --at <change> --to <folder>', 'Rebuild an earlier state in another folder', 0, 0, 'at', 'to'),
    command('check', 'Verify the stored audio and history, and compare the folder with them (can take hours)', 0, 0),
]

export interface Arguments {
    /** Null when only help or the version was asked for. */
    readonly command: Command | null
    readonly positionals: readonly string[]
    readonly yes: boolean
    readonly dryRun: boolean
    readonly help: boolean
    readonly version: boolean
    readonly acceptDoubleSpace: boolean
    readonly name?: string
    readonly into?: string
    readonly since?: string
    readonly until?: string
    readonly limit?: string
    readonly machine?: string
    readonly at?: string
    readonly to?: string
    readonly audioFrom?: string
    /** The role to set; absent when none was asked for. */
    readonly archive?: boolean
    readonly allVersions: boolean
    readonly only: boolean
    /** Folders of the library, as they were typed. */
    readonly hold: readonly string[]
    readonly program?: string
    /** Folders of an older copy, as they were typed. */
    readonly moved: readonly string[]
    readonly copies: readonly string[]
    readonly leave: readonly string[]
}

/** Whether JSON was asked for, told even from a command line that is otherwise wrong. */
export function wantsJson(argv: readonly string[]): boolean {
    const end = argv.indexOf('--')
    return argv.slice(0, end === -1 ? argv.length : end).some(word => word === '--json' || word === '--json=true')
}

const isOptionName = (name: string): name is OptionName => name in OPTIONS

/**
 * Refuses what yargs would get wrong: any value but "true" counts as false to it, so that --dry-run=yes would
 * carry the command out; of two values the last would count, and nothing tells which one was meant; and a word
 * such as -dash.wav is taken apart into letters.
 */
function requireUnderstood(words: readonly string[]): void {
    const given = new Map<OptionName, string>()
    words.forEach((word, index) => {
        const [, name = '', typed] = /^--([^=]+)(?:=(.*))?$/s.exec(word) ?? []
        if (isOptionName(name) && OPTIONS[name].type === 'boolean') {
            const next = words[index + 1]
            const value = typed ?? (next === 'false' ? next : 'true')
            if (value !== 'true' && value !== 'false') {
                throw new UsageError(`--${name} takes no value, or true or false, not ${JSON.stringify(value)}`)
            }
            if ((given.get(name) ?? value) !== value) {
                throw new UsageError(`--${name} was given both as true and as false`)
            }
            given.set(name, value)
        }
        // There are no options of one letter. A plain number is left to be an argument.
        if (/^-[^-]/.test(word) && !/^-\d+(\.\d+)?$/.test(word)) {
            const before = words[index - 1]?.slice(2) ?? ''
            const otherwise = isOptionName(before) && OPTIONS[before].type === 'string'
                ? `write --${before}=${word}` : 'put -- before it'
            throw new UsageError(`Unknown option: ${word}. If it is a name, ${otherwise}`)
        }
    })
}

/** yargs only splits the words: it must not print, exit, guess numbers or treat any word as a command. */
function split(words: readonly string[], names: readonly OptionName[]) {
    return yargs([...words])
        // First, so that yargs leaves the names "help" and "version" to the options here.
        .help(false).version(false)
        .options(Object.fromEntries(names.map(name => [name, OPTIONS[name]])))
        .parserConfiguration({
            'parse-numbers': false, 'parse-positional-numbers': false, 'boolean-negation': false,
            'dot-notation': false, 'camel-case-expansion': false,
        })
        .exitProcess(false).locale('en').strictOptions()
        .fail((message, error) => {
            throw new UsageError(message || error.message)
        })
        .parseSync()
}

export function parseArguments(argv: readonly string[]): Arguments {
    // yargs does not give what follows "--" to anything, so it is set aside: those are never options.
    const end = argv.indexOf('--')
    const head = end === -1 ? argv : argv.slice(0, end)
    const literal = end === -1 ? [] : argv.slice(end + 1)

    requireUnderstood(head)
    const everything = Object.keys(OPTIONS).filter(isOptionName)
    const [first, ...others] = [...split(head, everything)._.map(String), ...literal]
    const found = COMMANDS.find(({name}) => name === first)
    const asked = first === 'help' ? COMMANDS.find(({name}) => name === others[0]) : undefined
    const unknown = first === 'help' ? (asked ? undefined : others[0]) : (found ? undefined : first)
    if (unknown !== undefined) {
        throw new UsageError(`Unknown command: ${unknown}`)
    }
    const values = split(head, [...GLOBAL, ...found?.options ?? []])
    const flag = (name: OptionName): boolean => values[name] === true
    const text = (name: OptionName): string | undefined => {
        const value = values[name]
        if (value === undefined || typeof value === 'string') {
            return value
        }
        throw new UsageError(`--${name} was given more than once`)
    }
    /** An option that can be given more than once. */
    const texts = (name: OptionName): readonly string[] => {
        const value = values[name]
        return Array.isArray(value) ? value.map(String) : value === undefined ? [] : [String(value)]
    }
    // As false they would change nothing, which is not what someone who typed one meant.
    if (values['archive'] === false || values['no-archive'] === false) {
        throw new UsageError('The role is set with machine --archive or with machine --no-archive; neither takes false')
    }
    if (flag('archive') && flag('no-archive')) {
        throw new UsageError('--archive and --no-archive cannot both be given')
    }
    const help = flag('help') || first === 'help'
    const version = flag('version')
    const positionals = first === 'help' ? [] : others
    if (!help && !version) {
        if (!found) {
            throw new UsageError('Name a command')
        }
        if (positionals.length < found.min) {
            throw new UsageError(`Not enough arguments: sample-library ${found.usage}`)
        }
        if (positionals.length > found.max) {
            throw new UsageError(`Too many arguments: sample-library ${found.usage}`)
        }
    }
    return {
        command: found ?? asked ?? null, positionals, help, version,
        yes: flag('yes'), dryRun: flag('dry-run'), acceptDoubleSpace: flag('accept-double-space'),
        name: text('name'), into: text('into'), since: text('since'), until: text('until'), limit: text('limit'),
        machine: text('machine'), program: text('program'), allVersions: flag('all-versions'), only: flag('only'), at: text('at'), to: text('to'),
        audioFrom: text('audio-from'), hold: texts('hold'), moved: texts('moved'), copies: texts('copies'), leave: texts('leave'),
        archive: flag('archive') ? true : flag('no-archive') ? false : undefined,
    }
}

function optionLines(names: readonly OptionName[]): string[] {
    return names.map(name => `  ${`--${name}`.padEnd(24)}${OPTIONS[name].describe}`)
}

export function helpText(found: Command | null): string {
    if (found) {
        return [`sample-library ${found.usage}`, '', found.describe, '', 'Options:',
            ...optionLines([...found.options, ...GLOBAL])].join('\n')
    }
    return ['Usage: sample-library <command>', '', 'Commands:',
        ...COMMANDS.flatMap(({usage, describe}) => [`  sample-library ${usage}`, `      ${describe}`]),
        '', 'Options:', ...optionLines(GLOBAL), '',
        'Write -- before a name that begins with "-".'].join('\n')
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/** A day is local midnight. As an end it is the midnight after, so that the day is included. */
export function parseDay(option: 'since' | 'until', text: string): Date {
    const bad = new UsageError(`--${option} takes a day such as 2026-03-05, or a moment such as `
        + `2026-03-05T18:30, not ${JSON.stringify(text)}`)
    const match = DAY.exec(text)
    if (!match) {
        throw bad
    }
    const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])]
    const midnight = new Date(year, month, day)
    // A day that does not exist, such as 30 February, would become another one.
    if (midnight.getFullYear() !== year || midnight.getMonth() !== month || midnight.getDate() !== day) {
        throw bad
    }
    if (match[4] === undefined) {
        return option === 'since' ? midnight : new Date(year, month, day + 1)
    }
    const moment = new Date(text)
    if (Number.isNaN(moment.getTime())) {
        throw bad
    }
    return moment
}

export function parseLimit(text: string): number {
    if (!/^[1-9]\d*$/.test(text)) {
        throw new UsageError(`--limit takes a number from 1 up, not ${JSON.stringify(text)}`)
    }
    return Number(text)
}

export function requireChangeForm(text: string): void {
    if (!/^[0-9a-f]{7,64}$/i.test(text)) {
        throw new UsageError(`A change is named by at least 7 digits of its ID, not ${JSON.stringify(text)}`)
    }
}

/** The full ID of the one change whose ID starts so. */
export function matchChange(start: string, changes: readonly Change[]): ChangeId {
    requireChangeForm(start)
    const found = changes.filter(({id}) => id.startsWith(start.toLowerCase()))
    if (found.length === 1) {
        return found[0].id
    }
    if (found.length === 0) {
        throw new ManagerError('NOT_FOUND', `There is no change ${start}`, [start])
    }
    throw new ManagerError('NOT_FOUND', `Several changes start with ${start}; give more digits`,
        found.map(({id}) => id))
}

/** Null also for what is in a folder that is closed: what a word means can be told without it. */
export async function statsIfAllowed(file: string): Promise<Stats | null> {
    try {
        return await statsIfAny(stat, file)
    } catch (e) {
        if (isDenied(e)) {
            return null
        }
        throw e
    }
}

async function identityOf(file: string): Promise<string | null> {
    const found = await statsIfAllowed(file)
    return found ? `${found.dev}:${found.ino}` : null
}

/** The names that lead from the folder to the file, as they were typed; null if it is not in it. */
async function namesBelow(folder: string, file: string): Promise<string[] | null> {
    const wanted = await identityOf(folder)
    const names: string[] = []
    for (let at = file; ; at = path.dirname(at)) {
        // By identity on disk, since a folder can be named in several ways.
        if (await identityOf(at) === wanted) {
            return names
        }
        if (path.dirname(at) === at) {
            return null
        }
        names.unshift(path.basename(at))
    }
}

/** The real name of the part of a path that exists, followed by the rest. */
async function realName(file: string): Promise<string> {
    if (await statsIfAllowed(file)) {
        return realpath(file)
    }
    const above = path.dirname(file)
    return above === file ? file : path.join(await realName(above), path.basename(file))
}

/**
 * The library path that a word means; '' for the library folder itself. A relative path starts at the current
 * folder when that is in the library, and at the library's top otherwise. It need not exist.
 */
export async function libraryPath(word: string, folder: string, cwd: string): Promise<LibraryPath> {
    if (word === '') {
        throw new UsageError('A path cannot be empty')
    }
    const inside = await namesBelow(folder, await realName(cwd)) !== null
    const file = path.resolve(inside ? cwd : folder, word)
    // As typed first, which keeps a new letter case; a link from outside into the library needs the real name.
    const names = await namesBelow(folder, file) ?? await namesBelow(folder, await realName(file))
    if (names === null) {
        throw new UsageError(`${JSON.stringify(word)} is not inside the library folder ${folder}`)
    }
    return names.join('/')
}

/** A word as it is typed in a shell. */
export function quoted(word: string): string {
    return /^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`
}

/**
 * Gives library paths as they are to be typed in the current folder, so that libraryPath reads them back; '' is the
 * library folder itself.
 */
export async function typedFrom(folder: string, cwd: string): Promise<(file: LibraryPath) => string> {
    const names = await namesBelow(folder, await realName(cwd))
    return file => {
        const word = names === null ? file : path.posix.relative(names.join('/'), file)
        return quoted(word.startsWith('-') ? `./${word}` : word || '.')
    }
}
