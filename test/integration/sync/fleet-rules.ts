/**
 * What each machine of a random session is to have, worked out from what its owner typed and from the history alone. It follows the text
 * "Holding part of the library" of the design and takes nothing from the program, so that a mistake there is not made here as well.
 */
import {ChangeId, ContentHash, LibraryPath, Operation} from "@/manager/types"
import {LibraryLab} from "../manager/library-lab"
import {git, SampleHistory, sampleHistories, samples} from "./fleet-reading"

export type Typed = Extract<Operation, {kind: 'hold'}> | Extract<Operation, {kind: 'release'}>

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
    readonly target: ChangeId | null
    /** Whether an undo or redo is of only a part of its target. */
    readonly isPart: boolean
    readonly moved: Move | null
}

/** What belongs on a machine as of one change. */
export interface Belonging {
    readonly rules: readonly ModelRule[]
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
    /** Notes what an owner typed, for the change that came of it. */
    note(change: ChangeId, typed: Typed): void
    /** The holds and releases of a machine for which nothing was noted. */
    unnoted(lab: LibraryLab, machine: string, at: ChangeId): readonly ChangeId[]
    rulesOf(lab: LibraryLab, machine: string, at: ChangeId): readonly ModelRule[]
    belonging(lab: LibraryLab, machine: string, at: ChangeId): Belonging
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
        const inUse = names.filter(name => live.some(path => isBelow(path, name)))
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

export function createRulesModel(): RulesModel {
    const typed = new Map<ChangeId, Typed>()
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
            known.set(id, {
                parents, history: new Set([id, ...parents.flatMap(parent => [...known.get(parent)?.history ?? []])]),
                kind: stringOf(meta, 'kind'), machine: stringOf(meta, 'machine'),
                target: typeof target === 'string' ? target : null, isPart: fieldOf(meta, 'path') !== undefined,
                moved: moved === undefined ? null : {from: stringOf(moved, 'from'), to: stringOf(moved, 'to')},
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

    const writesOf = (machine: string, history: ReadonlySet<ChangeId>): readonly ChangeId[] => [...history].filter(id => {
        const made = madeOf(id)
        return made.machine === machine && (made.kind === 'hold' || made.kind === 'release')
    })

    /** An undo or redo moves the other way round from its target, which can be one itself. */
    function moveOf(id: ChangeId): Move | null {
        const {target, isPart, moved} = madeOf(id)
        if (target === null) {
            return moved
        }
        const back = isPart ? null : moveOf(target)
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

    function rulesOf(lab: LibraryLab, machine: string, at: ChangeId): readonly ModelRule[] {
        const {history} = read(lab, at)
        const writes = writesOf(machine, history)
        const last = writes.filter(id => !writes.some(other => other !== id && madeOf(other).history.has(id))).sort().pop()
        if (last === undefined) {
            return []
        }
        const what = typed.get(last)
        if (what === undefined) {
            throw new Error(`The session has not noted what was typed for the change ${last}`)
        }
        const written = after(lab, machine, madeOf(last).parents[0], what)
        const {history: seen} = madeOf(last)
        const moves = inOrder([...history].filter(id => !seen.has(id))).flatMap(id => moveOf(id) ?? [])
        return tidied(followed(written, moves, samples(lab, at).map(({path}) => path)))
    }

    const after: RulesModel['after'] = (lab, machine, at, what) =>
        tidied(typedAfter(what.kind === 'hold' && what.only ? [] : rulesOf(lab, machine, at), what))

    /** By where the sample is or was last; null if the history does not say that plainly. */
    function belongs({now, paths}: SampleHistory, holds: Belonging['holds']): boolean | null {
        const answers = new Set((now === null ? [...paths] : [now]).map(holds))
        return answers.size === 1 ? answers.has(true) : null
    }

    return {
        note: (change, what) => void typed.set(change, what),
        unnoted: (lab, machine, at) => writesOf(machine, read(lab, at).history).filter(id => !typed.has(id)),
        rulesOf, after,
        belonging(lab, machine, at) {
            const key = `${machine} ${at}`
            const already = found.get(key)
            if (already) {
                return already
            }
            const rules = rulesOf(lab, machine, at)
            const holds: Belonging['holds'] = name => isHeldBy(rules, name)
            const all = [...sampleHistories(lab, at).values()]
            const contentsOf = (wanted: boolean | null): readonly ContentHash[] =>
                all.filter(sample => belongs(sample, holds) === wanted).flatMap(({contents}) => [...contents])
            const needed = new Set(contentsOf(true))
            const other = new Set([...needed, ...contentsOf(null)])
            const belonging = {rules, holds, needed, idle: new Set(contentsOf(false).filter(hash => !other.has(hash)))}
            found.set(key, belonging)
            return belonging
        },
    }
}
