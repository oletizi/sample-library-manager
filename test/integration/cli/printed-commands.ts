/** The commands that status prints, as they are to be typed. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {Conflict} from "@/manager/types"
import {LibraryLab} from "../manager/library-lab"
import {createTwin} from "../manager/twin-lab"
import {Ran, run} from "./cli-lab"

export function cliOn(lab: LibraryLab, ...argv: string[]): Promise<Ran> {
    const config = path.join(lab.root, 'config.json')
    fs.writeFileSync(config, JSON.stringify({version: 1, folder: lab.folder}))
    return run(argv, {SAMPLE_LIBRARY_CONFIG: config, HOME: lab.root}, {answer: true})
}

export interface Printed {
    readonly kind: Conflict['kind']
    readonly label: string
    /** One after another. */
    readonly commands: readonly string[]
}

const TITLES: Record<string, Conflict['kind']> = {
    'Edited twice': 'edited-twice', 'Moved twice': 'moved-twice', 'Same name': 'name-taken', 'Same sample': 'same-sample',
    'Edited or settled on one machine and deleted on another': 'edited-and-deleted',
}

export function printedIn(out: string): readonly Printed[] {
    const found: {kind: Conflict['kind']; label: string; commands: string[]}[] = []
    let kind: Conflict['kind'] | undefined
    for (const line of out.split('\n')) {
        kind = TITLES[/^([A-Z][a-z ]+):/.exec(line)?.[1] ?? ''] ?? kind
        const [, label, command] = /^ {6}(.*): sample-library (.*)$/.exec(line) ?? []
        if (command === undefined || kind === undefined) {
            continue
        }
        if (label.trim() === 'and then') {
            found[found.length - 1].commands.push(command)
        } else {
            found.push({kind, label, commands: [command]})
        }
    }
    return found
}

/** The words that a shell makes of it, with a path of the owner's own where the command leaves that open. */
export function wordsOf(command: string, count: number): string[] {
    const typed = command.replace('<new path>', `'My own/${count}.wav'`)
    return execFileSync('sh', ['-c', `printf '%s\\0' ${typed}`], {encoding: 'utf8'}).split('\0').slice(0, -1)
}

export const conflictsOf = async (lab: LibraryLab): Promise<readonly Conflict[]> => (await (await lab.open()).status()).conflicts

/**
 * Runs all that status prints about conflicts, each choice on a copy of the library, and returns it. Nothing may be refused.
 * `codes` are how each may end: 4 where the folder cannot follow, as a file of the owner's is in the way.
 */
export async function runEveryChoice(lab: LibraryLab, codes: readonly number[] = [0]): Promise<readonly Printed[]> {
    const {out} = await cliOn(lab, 'status')
    const before = await conflictsOf(lab)
    const printed = printedIn(out)
    expect(new Set(printed.map(({kind}) => kind))).toEqual(new Set(before.map(({kind}) => kind)))
    for (const {kind, label, commands} of printed) {
        const copy = createTwin(lab)
        try {
            for (const [n, command] of commands.entries()) {
                const {code, err} = await cliOn(copy, ...wordsOf(command, n))
                expect({label, command, isDone: codes.includes(code), err}).toEqual({label, command, isDone: true, err: ''})
            }
            const count = (conflicts: readonly Conflict[]): number => conflicts.filter(conflict => conflict.kind === kind).length
            expect({label, isGone: count(await conflictsOf(copy)) < count(before)}).toEqual({label, isGone: true})
        } finally {
            copy.cleanUp()
        }
    }
    return printed
}

/** The commands that follow a line with the label in what status printed, each on a line of its own, with the owner's words in them. */
export function commandsAfter(out: string, label: string, words: Readonly<Record<string, string>>): string[] {
    const lines = out.split('\n')
    const at = lines.findIndex(line => line.includes(label))
    if (at === -1) {
        throw new Error(`Nothing says ${label}: ${out}`)
    }
    const commands: string[] = []
    for (const line of lines.slice(at + 1)) {
        if (!/^ +(?:mv -i|sample-library) /.test(line)) {
            break
        }
        commands.push(Object.entries(words).reduce((text, [word, own]) => text.replaceAll(word, own), line.trim()))
    }
    return commands
}

/** Types a command in a shell, in which sample-library is the command line under test. */
export async function typeOn(lab: LibraryLab, command: string): Promise<void> {
    const [, own] = /^sample-library (.*)$/.exec(command) ?? []
    if (own === undefined) {
        execFileSync('sh', ['-c', command], {stdio: ['ignore', 'pipe', 'pipe']})
        return
    }
    const {code, err} = await cliOn(lab, ...wordsOf(own, 0))
    // These libraries are connected to no other machine, which a sync ends with 4 for.
    expect({command, code, err}).toEqual({command, code: own === 'sync' ? 4 : 0, err: ''})
}
