/**
 * What each machine of a random session is to have, worked out from what its owner typed and from the history alone. It follows the text
 * "Holding part of the library" of the design and takes nothing from the program, so that a mistake there is not made here as well.
 */
import {ChangeId, ContentHash, LibraryPath, Operation} from "@/manager/types"
import {LibraryLab} from "../manager/library-lab"
import {git, SampleHistory, sampleHistories, samples} from "./fleet-reading"

export type Typed = Extract<Operation, {kind: 'hold'}> | Extract<Operation, {kind: 'release'}>
/** Everything typed that a machine's rules depend on: they follow folders that are moved, and moved back. */
export type Noted = Typed | Extract<Operation, {kind: 'move'}> | Extract<Operation, {kind: 'undo'}> | Extract<Operation, {kind: 'redo'}>

export const isNoted = (operation: Operation): operation is Noted => ['hold', 'release', 'move', 'undo', 'redo'].includes(operation.kind)

export interface ModelRule {
    readonly folder: LibraryPath
    readonly held: boolean
}

interface Move {
    readonly from: LibraryPath
    readonly to: LibraryPath
}

/** A change as its message tells of it. */
interface Made {
    readonly parents: readonly ChangeId[]
    /** The change itself and all that it was made after. */
    readonly history: ReadonlySet<ChangeId>
    readonly kind: string
    readonly machine: string
    /** What it says of a move, an undo or a redo, to be compared with what was typed. Nothing is worked out from it. */
    readonly said: string
}

/** What belongs on a machine as of one change. */
export interface Belonging {
    readonly rules: readonly ModelRule[]
    /** Whether choices that its owner made without knowing of each other stand side by side there, and do not come to the same. */
    readonly isUnsettled: boolean
    holds(path: LibraryPath): boolean
    /** Every version of the samples that belong there: none of it may be let go of. */
    readonly needed: ReadonlySet<ContentHash>
    /**
     * What the history knows and no sample has or had that belongs there. A sample whose record is gone altogether, as that of a copy which a
     * merge does without, was at some place last, but the history does not say plainly at which: its audio is in neither of the two.
     */
    readonly idle: ReadonlySet<ContentHash>
}

export interface RulesModel {
    /** Notes what an owner typed, for the change that came of it, which has to tell the same. */
    note(change: ChangeId, typed: Noted): void
    /** The changes of a machine for which something should have been noted, and was not. */
    unnoted(lab: LibraryLab, machine: string, at: ChangeId): readonly ChangeId[]
    rulesOf(lab: LibraryLab, machine: string, at: ChangeId): readonly ModelRule[]
    belonging(lab: LibraryLab, machine: string, at: ChangeId): Belonging
    /** The changes by which a machine has chosen folders. */
    choices(lab: LibraryLab, machine: string, at: ChangeId): readonly ChangeId[]
    /** The rules that a machine would have if its owner typed this now. */
    after(lab: LibraryLab, machine: string, at: ChangeId, typed: Typed): readonly ModelRule[]
}

/** The same for two names that a disk takes for one. An ß is SS in capitals. */
export const keyOf = (name: LibraryPath): string => name.normalize('NFC').toUpperCase().toLowerCase()
export const isBelow = (name: LibraryPath, folder: LibraryPath): boolean =>
    folder === '' || keyOf(name) === keyOf(folder) || keyOf(name).startsWith(`${keyOf(folder)}/`)

/** The folders that a path lies in, the innermost first, with the whole library at the end. */
export function foldersOver(name: LibraryPath): readonly LibraryPath[] {
    const parts = name.split('/')
    return parts.map((_, index) => parts.slice(0, parts.length - 1 - index).join('/'))
}

/** The rule with the longest folder at or above the path counts. Without any, the path is held. */
export function isHeldBy(rules: readonly ModelRule[], name: LibraryPath): boolean {
    for (const folder of [name, ...name === '' ? [] : foldersOver(name)]) {
        const rule = rules.find(each => keyOf(each.folder) === keyOf(folder))
        if (rule) {
            return rule.held
        }
    }
    return true
}

/** Without what changes nothing, so that two sets of rules that mean the same are the same. */
function tidied(rules: readonly ModelRule[]): readonly ModelRule[] {
    const kept: ModelRule[] = []
    for (const rule of [...rules].sort((a, b) => a.folder.length - b.folder.length)) {
        if (isHeldBy(kept, rule.folder) !== rule.held) {
            kept.push(rule)
        }
    }
    return kept
}

const textOf = (rules: readonly ModelRule[]): readonly string[] =>
    tidied(rules).map(({folder, held}) => `${held ? 'hold' : 'release'} ${keyOf(folder)}`).sort()

export const meanTheSame = (some: readonly ModelRule[], others: readonly ModelRule[]): boolean =>
    JSON.stringify(textOf(some)) === JSON.stringify(textOf(others))

export const ruleText = (rules: readonly ModelRule[]): string => rules.length === 0 ? 'everything' : textOf(rules).join(', ')

/** What typing a hold or release makes of the rules, folder by folder. */
function typedAfter(rules: readonly ModelRule[], typed: Typed): readonly ModelRule[] {
    const held = typed.kind === 'hold'
    const begun = typed.kind === 'hold' && typed.only ? [{folder: '', held: false}] : rules
    return typed.folders.reduce((all, folder) => {
        const others = all.filter(rule => !isBelow(rule.folder, folder))
        return isHeldBy(others, folder) === held ? others : [...others, {folder, held}]
    }, begun)
}

/** The name of something at or below `from` once that is at `to`. */
const movedName = (name: LibraryPath, {from, to}: Move): LibraryPath =>
    [...to === '' ? [] : [to], ...name.split('/').slice(from.split('/').length)].join('/')

/** Every name that a held folder has had, the last one at the end. */
function allNames(folder: LibraryPath, moves: readonly Move[]): readonly LibraryPath[] {
    let names: readonly LibraryPath[] = [folder]
    for (const move of moves) {
        for (const next of names.filter(name => isBelow(name, move.from)).map(name => movedName(name, move))) {
            names = [...names.filter(name => keyOf(name) !== keyOf(next)), next]
        }
    }
    return names
}

/** `live` are the paths of the live samples. */
function followed(rules: readonly ModelRule[], moves: readonly Move[], live: readonly LibraryPath[]): readonly ModelRule[] {
    const held = rules.filter(rule => rule.held).flatMap(({folder}) => {
        const names = allNames(folder, moves)
        // Rules are for folders: a sample that has just the name which the folder had is none of that folder.
        const inUse = names.filter(name => live.some(path => keyOf(path) !== keyOf(name) && isBelow(path, name)))
        return inUse.length > 0 ? inUse : names.slice(-1)
    }).map(folder => ({folder, held: true}))
    const released = rules.filter(rule => !rule.held)
        .map(({folder}) => moves.reduce((name, move) => isBelow(name, move.from) ? movedName(name, move) : name, folder))
        // Of two rules for one folder, the one that holds counts.
        .filter(folder => !held.some(rule => keyOf(rule.folder) === keyOf(folder)))
        .map(folder => ({folder, held: false}))
    return [...held, ...released]
}

const fieldOf = (value: unknown, name: string): unknown => typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined

function stringOf(value: unknown, name: string): string {
    const found = fieldOf(value, name)
    if (typeof found !== 'string') {
        throw new Error(`A change has no ${name}: ${JSON.stringify(value)}`)
    }
    return found
}

/** What the message of the change that comes of this is to say, as `Made` has it. */
function sayingOf(typed: Noted): string {
    switch (typed.kind) {
        case 'move':
            return JSON.stringify({from: typed.from, to: typed.to})
        case 'undo':
        case 'redo':
            return JSON.stringify({target: typed.change, path: typed.path})
        default:
            return '{}'
    }
}

export function createRulesModel(): RulesModel {
    const typed = new Map<ChangeId, Noted>()
    const known = new Map<ChangeId, Made>()
    /** History never alters, so what belongs on a machine as of a change does not either. */
    const found = new Map<string, Belonging>()

    function read(lab: LibraryLab, at: ChangeId): Made {
        const already = known.get(at)
        if (already) {
            return already
        }
        const out = git(lab, ['log', '--topo-order', '--reverse', '--format=%H%x1f%P%x1f%B%x1e', at]).toString()
        for (const entry of out.split('\x1e').map(text => text.trim()).filter(text => text !== '')) {
            const [id, before, message] = entry.split('\x1f')
            if (known.has(id)) {
                continue
            }
            const meta: unknown = JSON.parse(message.trim().split('\n').pop() ?? '')
            const parents = before.split(' ').filter(parent => parent !== '')
            const [target, moved] = [fieldOf(meta, 'target'), fieldOf(meta, 'moved')]
            const isMove = moved !== undefined
            known.set(id, {
                parents, history: new Set([id, ...parents.flatMap(parent => [...known.get(parent)?.history ?? []])]),
                kind: stringOf(meta, 'kind'), machine: stringOf(meta, 'machine'),
                said: JSON.stringify(isMove ? {from: stringOf(moved, 'from'), to: stringOf(moved, 'to')}
                    : target === undefined ? {} : {target, path: fieldOf(meta, 'path')}),
            })
        }
        return madeOf(at)
    }

    function madeOf(id: ChangeId): Made {
        const made = known.get(id)
        if (made === undefined) {
            throw new Error(`The history has no change ${id}`)
        }
        return made
    }

    const madeBy = (machine: string, history: ReadonlySet<ChangeId>, kinds: readonly string[]): readonly ChangeId[] =>
        [...history].filter(id => madeOf(id).machine === machine && kinds.includes(madeOf(id).kind))

    function typedFor(id: ChangeId): Noted {
        const what = typed.get(id)
        if (what === undefined) {
            throw new Error(`The session has not noted what was typed for the change ${id}, a ${madeOf(id).kind}`)
        }
        return what
    }

    /** What was typed, not what the program says of it. An undo or redo moves the other way round from its target, which can be one itself. */
    function moveOf(id: ChangeId): Move | null {
        if (!['move', 'undo', 'redo'].includes(madeOf(id).kind)) {
            return null
        }
        const what = typedFor(id)
        if (what.kind === 'move') {
            return {from: what.from, to: what.to}
        }
        const back = (what.kind === 'undo' || what.kind === 'redo') && what.path === undefined ? moveOf(what.change) : null
        return back && {from: back.to, to: back.from}
    }

    /** Each after those that it was made after, and of several that could be next the one with the lowest ID. */
    function inOrder(changes: Iterable<ChangeId>): readonly ChangeId[] {
        const left = new Set(changes)
        const sorted: ChangeId[] = []
        while (left.size > 0) {
            const [next] = [...left].filter(id => madeOf(id).parents.every(parent => !left.has(parent))).sort()
            left.delete(next)
            sorted.push(next)
        }
        return sorted
    }

    const choices: RulesModel['choices'] = (lab, machine, at) => madeBy(machine, read(lab, at).history, ['hold', 'release'])

    /** What each choice comes to that no other was made after, followed by itself. There are several after the machine was put back from a backup. */
    function standing(lab: LibraryLab, machine: string, at: ChangeId): readonly (readonly ModelRule[])[] {
        const {history} = read(lab, at)
        const made = choices(lab, machine, at)
        const last = made.filter(id => !made.some(other => other !== id && madeOf(other).history.has(id)))
        return last.map(id => {
            const what = typedFor(id)
            if (what.kind !== 'hold' && what.kind !== 'release') {
                throw new Error(`The change ${id} is a ${madeOf(id).kind}, and a ${what.kind} was typed`)
            }
            const written = after(lab, machine, madeOf(id).parents[0], what)
            const {history: seen} = madeOf(id)
            const moves = inOrder([...history].filter(other => !seen.has(other))).flatMap(other => moveOf(other) ?? [])
            return tidied(followed(written, moves, samples(lab, at).map(({path}) => path)))
        })
    }

    /** Whatever any of them holds is held. Without any, that is everything. */
    const isHeldByAny = (sets: readonly (readonly ModelRule[])[], name: LibraryPath): boolean =>
        sets.length === 0 || sets.some(rules => isHeldBy(rules, name))

    /** The same as one list. */
    function together(sets: readonly (readonly ModelRule[])[]): readonly ModelRule[] {
        const folders = new Map(sets.flat().map(({folder}) => [keyOf(folder), folder]))
        return tidied([...folders.values()].map(folder => ({folder, held: isHeldByAny(sets, folder)})))
    }

    const rulesOf: RulesModel['rulesOf'] = (lab, machine, at) => together(standing(lab, machine, at))

    const after: RulesModel['after'] = (lab, machine, at, what) =>
        tidied(typedAfter(what.kind === 'hold' && what.only ? [] : rulesOf(lab, machine, at), what))

    /** By where the sample is or was last; null if the history does not say that plainly. */
    function belongs({now, paths}: SampleHistory, holds: Belonging['holds']): boolean | null {
        const answers = new Set((now === null ? [...paths] : [now]).map(holds))
        return answers.size === 1 ? answers.has(true) : null
    }

    return {
        note(change, what) {
            const {kind, said} = madeOf(change)
            expect({change, kind, said}).toEqual({change, kind: what.kind, said: sayingOf(what)})
            typed.set(change, what)
        },
        unnoted: (lab, machine, at) =>
            madeBy(machine, read(lab, at).history, ['hold', 'release', 'move', 'undo', 'redo']).filter(id => !typed.has(id)),
        rulesOf, after, choices,
        belonging(lab, machine, at) {
            const key = `${machine} ${at}`
            const already = found.get(key)
            if (already) {
                return already
            }
            const sets = standing(lab, machine, at)
            const holds: Belonging['holds'] = name => isHeldByAny(sets, name)
            const all = [...sampleHistories(lab, at).values()]
            const contentsOf = (wanted: boolean | null): readonly ContentHash[] =>
                all.filter(sample => belongs(sample, holds) === wanted).flatMap(({contents}) => [...contents])
            const needed = new Set(contentsOf(true))
            const other = new Set([...needed, ...contentsOf(null)])
            const isUnsettled = sets.some(rules => !meanTheSame(rules, sets[0]))
            const idle = new Set(contentsOf(false).filter(hash => !other.has(hash)))
            const belonging = {rules: together(sets), isUnsettled, holds, needed, idle}
            found.set(key, belonging)
            return belonging
        },
    }
}
