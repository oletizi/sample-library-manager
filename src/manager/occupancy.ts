import {pathKey} from "@/manager/paths"
import {LibraryPath} from "@/manager/types"

/** The keys of the folders a path lies in. */
function foldersOf(key: string): string[] {
    const found: string[] = []
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
        found.push(key.slice(0, i))
    }
    return found
}

function include(map: Map<string, Set<string>>, key: string, owner: string): void {
    const owners = map.get(key)
    if (owners) {
        owners.add(owner)
    } else {
        map.set(key, new Set([owner]))
    }
}

function exclude(map: Map<string, Set<string>>, key: string, owner: string): void {
    const owners = map.get(key)
    owners?.delete(owner)
    if (owners?.size === 0) {
        map.delete(key)
    }
}

/**
 * Which paths are in use, by whom, kept up to date as files come and go. Two files clash here when
 * findClashes would group them: the same path, or one where the other needs a folder.
 */
export class Occupancy {
    private readonly files = new Map<string, Set<string>>()
    private readonly folders = new Map<string, Set<string>>()

    add(owner: string, path: LibraryPath): void {
        const key = pathKey(path)
        include(this.files, key, owner)
        foldersOf(key).forEach(folder => include(this.folders, folder, owner))
    }

    remove(owner: string, path: LibraryPath): void {
        const key = pathKey(path)
        exclude(this.files, key, owner)
        foldersOf(key).forEach(folder => exclude(this.folders, folder, owner))
    }

    /** The owners of the files that clash with one at this path, leaving out `self`. */
    *others(path: LibraryPath, self?: string): Generator<string> {
        const key = pathKey(path)
        const sets = [this.files.get(key), this.folders.get(key), ...foldersOf(key).map(f => this.files.get(f))]
        for (const owners of sets) {
            for (const owner of owners ?? []) {
                if (owner !== self) {
                    yield owner
                }
            }
        }
    }

    isFree(path: LibraryPath, self?: string): boolean {
        return this.others(path, self).next().done === true
    }

    /** Whether a file is where this path needs a folder, so that no other name in that folder would help. */
    isBelowFile(path: LibraryPath): boolean {
        return foldersOf(pathKey(path)).some(folder => this.files.has(folder))
    }
}
