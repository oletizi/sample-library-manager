import {isUnder, pathKey} from "@/manager/paths"
import {LibraryPath} from "@/manager/types"

/** Whether a machine holds a folder. '' is the whole library. */
export interface HoldRule { readonly folder: LibraryPath; readonly held: boolean }

/**
 * Which folders a machine holds. Without rules it holds everything. There is one form for all rules that mean the same:
 * sorted by folder as plain strings, no two for the same path key, and none that changes nothing given the others.
 */
export type Rules = readonly HoldRule[]

/** What the rule with the longest folder at or above a path key says; held if there is none. */
function heldAt(byKey: ReadonlyMap<string, boolean>, key: string): boolean {
    for (let folder = key; ; folder = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))) {
        const held = byKey.get(folder)
        if (held !== undefined) {
            return held
        }
        if (folder === '') {
            return true
        }
    }
}

/** Tells of each of many paths whether it is held. */
export function holderOf(rules: Rules): (path: LibraryPath) => boolean {
    const byKey = new Map(rules.map(rule => [pathKey(rule.folder), rule.held]))
    return path => byKey.size === 0 || heldAt(byKey, pathKey(path))
}

export const isHeld = (rules: Rules, path: LibraryPath): boolean => holderOf(rules)(path)

/** Whether both hold the same, however their folders are spelled. */
export const sameRules = (a: Rules, b: Rules): boolean => {
    const keysOf = (rules: Rules): string => JSON.stringify(rules.map(({folder, held}) => [pathKey(folder), held]).sort())
    return keysOf(a) === keysOf(b)
}

function byFolder(a: HoldRule, b: HoldRule): number {
    return a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0
}

/** Brings any list into the one form of rules. Of two rules for one folder, the one that holds wins. */
export function normaliseRules(rules: readonly HoldRule[]): Rules {
    const byKey = new Map<string, HoldRule>()
    // Sorted first, so that the spelling which stays does not depend on the order of the list.
    for (const rule of [...rules].sort(byFolder)) {
        const key = pathKey(rule.folder)
        const other = byKey.get(key)
        if (!other || (rule.held && !other.held)) {
            byKey.set(key, rule)
        }
    }
    const kept = new Map<string, boolean>()
    // The key of a folder is shorter than those of all within it, so what is above a rule is settled before it.
    const outermostFirst = [...byKey].sort(([a], [b]) => a.length - b.length)
    const needed = outermostFirst.filter(([key, {held}]) => {
        const changes = heldAt(kept, key) !== held
        if (changes) {
            kept.set(key, held)
        }
        return changes
    })
    return needed.map(([, rule]) => rule).sort(byFolder)
}

/** The rules once these folders are held, or released, with everything in them. */
export function withHeld(rules: Rules, folders: readonly LibraryPath[], held: boolean): Rules {
    const others = rules.filter(rule => !folders.some(folder => isUnder(rule.folder, folder)))
    return normaliseRules([...others, ...folders.map(folder => ({folder, held}))])
}

/** The rules by which a path is held if any of these holds it. */
export function heldByAny(all: readonly Rules[]): Rules {
    const holders = all.map(holderOf)
    // Between two folders that any of them names, nothing changes in any of them.
    return normaliseRules(all.flat().map(({folder}) => ({folder, held: holders.some(holds => holds(folder))})))
}

/** The rules of a machine that holds these folders and nothing else. */
export function onlyHeld(folders: readonly LibraryPath[]): Rules {
    return withHeld([{folder: '', held: false}], folders, true)
}
