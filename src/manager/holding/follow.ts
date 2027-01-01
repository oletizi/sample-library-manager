import {HoldRule, normaliseRules, Rules} from "@/manager/holding/rules"
import {ancestors, isUnder, pathKey, rebase} from "@/manager/paths"
import {LibraryPath} from "@/manager/types"

/** A folder, or a single sample, that got another name. Neither is ever '': the whole library cannot be moved. */
export interface FolderMove { readonly from: LibraryPath; readonly to: LibraryPath }

/** The names that a held folder has had by path key, the one it got last at the end. */
type Names = ReadonlyMap<string, LibraryPath>

/** The one name that a released folder has now. Those that it had before may be of other folders since. */
function nameAfter(folder: LibraryPath, moves: readonly FolderMove[]): LibraryPath {
    return moves.reduce((name, {from, to}) => isUnder(name, from) ? rebase(name, from, to) : name, folder)
}

function namesAfter(folder: LibraryPath, moves: readonly FolderMove[]): Names {
    const names = new Map([[pathKey(folder), folder]])
    for (const {from, to} of moves) {
        for (const name of [...names.values()].filter(known => isUnder(known, from))) {
            const next = rebase(name, from, to)
            const key = pathKey(next)
            // Taken out first: a name that comes back is the last one again, in the letters it has now.
            names.delete(key)
            names.set(key, next)
        }
    }
    return names
}

/** Those of the folder keys that have a live sample. */
function withSamples(folders: ReadonlySet<string>, live: Iterable<LibraryPath>): ReadonlySet<string> {
    const found = new Set<string>()
    for (const path of live) {
        for (const folder of ancestors(pathKey(path))) {
            if (folders.has(folder)) {
                found.add(folder)
            }
        }
    }
    return found
}

/**
 * Follows rules through the moves made since they were written, each move after those it was made after. Moves that knew
 * nothing of each other, or an undo that could not take everything back, can leave a folder at several places. If it is
 * held, it is held at each that has live samples. If it is released, only one place is: of moves that knew nothing of
 * each other, the first in the list decides. So when in doubt, more is held and not less.
 *
 * One folder has one rule. So a released folder that ends at a folder with samples of its own releases those too, just as
 * a sample leaves that is moved into a released folder. If a rule that holds ends there as well, that one wins. It takes
 * two machines at work at the same time, the API, or one machine that deletes a folder, moves the released one to its place and
 * undoes the deletion. Nothing leaves the library, and `hold` brings the files back.
 */
export function followMoves(rules: Rules, moves: readonly FolderMove[], live: Iterable<LibraryPath>): Rules {
    const released = rules.filter(rule => !rule.held).map(({folder}) => ({folder: nameAfter(folder, moves), held: false}))
    const followed = rules.filter(rule => rule.held).map(({folder}) => namesAfter(folder, moves))
    const uncertain = followed.filter(names => names.size > 1).flatMap(names => [...names.keys()])
    const used = uncertain.length > 0 ? withSamples(new Set(uncertain), live) : new Set<string>()
    const held = followed.flatMap((names): HoldRule[] => {
        const inUse = [...names].filter(([key]) => used.has(key))
        const counting = inUse.length > 0 ? inUse : [...names].slice(-1)
        return counting.map(([, folder]) => ({folder, held: true}))
    })
    return normaliseRules([...released, ...held])
}
