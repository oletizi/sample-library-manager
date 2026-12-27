import {ManagerError} from "@/manager/errors"
import {LibraryPath, SampleRecord} from "@/manager/types"

/** Line breaks and NUL cannot be recorded; unpaired surrogates do not survive being written as UTF-8. */
const UNRECORDABLE = /[\n\0\p{Surrogate}]/u
const REFUSED_SEGMENTS: readonly string[] = ['', '.', '..', '.DS_Store']

/** Checks a relative, "/"-separated path and returns it in NFC. Nothing else is normalised. */
export function toLibraryPath(input: string): LibraryPath {
    if (UNRECORDABLE.test(input) || input.split('/').some(s => REFUSED_SEGMENTS.includes(s))) {
        throw new ManagerError('BAD_PATH', `Not a library path: ${JSON.stringify(input)}`, [input])
    }
    return input.normalize('NFC')
}

/**
 * Paths with the same key count as the same path: those that differ in Unicode form or letter case, as on APFS,
 * for which "straße" is "STRASSE" too. The rule is the same on every system, and must stay as it is: a
 * journal can hold only paths that differ by it.
 */
export function pathKey(p: LibraryPath): string {
    // Lower case alone keeps the sharp s and the final sigma apart from their capitals. Which sigma toLowerCase
    // gives depends on what follows, so that a part of a path would not have the key it has within the path.
    return p.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().replace(/ς/g, 'σ')
}

/** True for the folder itself and everything below it; '' contains everything. */
export function isUnder(p: LibraryPath, folder: LibraryPath): boolean {
    if (folder === '') {
        return true
    }
    const key = pathKey(p)
    const folderKey = pathKey(folder)
    return key === folderKey || key.startsWith(`${folderKey}/`)
}

/** Moves a path from one folder to another, keeping the spelling of the part below the folder. */
export function rebase(p: LibraryPath, from: LibraryPath, to: LibraryPath): LibraryPath {
    if (!isUnder(p, from)) {
        throw new ManagerError('BAD_PATH', `${JSON.stringify(p)} is not under ${JSON.stringify(from)}`, [p, from])
    }
    // Counted in segments: lower-casing can change a string's length.
    const depth = from === '' ? 0 : from.split('/').length
    const rest = p.split('/').slice(depth)
    return toLibraryPath((to === '' ? rest : [to, ...rest]).join('/'))
}

/** The keys of the folders a path key lies in, outermost first. */
export function ancestors(key: string): string[] {
    const found: string[] = []
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
        found.push(key.slice(0, i))
    }
    return found
}

/**
 * Groups of live paths that cannot exist together: the same path more than once,
 * or a file that other paths need as a folder.
 */
export function findClashes(records: Iterable<SampleRecord>): readonly (readonly LibraryPath[])[] {
    const files = new Map<string, LibraryPath[]>()
    for (const record of records) {
        if (record.deleted) {
            continue
        }
        const key = pathKey(record.path)
        const paths = files.get(key)
        if (paths) {
            paths.push(record.path)
        } else {
            files.set(key, [record.path])
        }
    }
    const below = new Map<string, LibraryPath[]>()
    for (const [key, paths] of files) {
        for (const ancestor of ancestors(key)) {
            if (!files.has(ancestor)) {
                continue
            }
            const found = below.get(ancestor) ?? []
            below.set(ancestor, found)
            for (const path of paths) {
                found.push(path)
            }
        }
    }
    const groups: LibraryPath[][] = []
    for (const [key, paths] of files) {
        const under = below.get(key)
        if (under) {
            groups.push([...paths, ...under])
        } else if (paths.length > 1) {
            groups.push(paths)
        }
    }
    return groups
}
