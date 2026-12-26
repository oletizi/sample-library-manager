/** How conflicts between machines are put into words. */
import {plain} from "@/cli/plain"
import {Conflict, LibraryPath} from "@/manager/types"

function isInFolder(holder: LibraryPath, name: LibraryPath): boolean {
    return holder.split('/').length > name.split('/').length
}

/** What happened, in words that fit before and after the conflict is settled. */
function conflictLine(conflict: Conflict): string {
    const {path} = conflict
    switch (conflict.kind) {
        case 'edited-twice': {
            const {copies} = conflict
            return `${path}: edited on more than one machine; the other `
                + `${copies.length === 1 ? 'version is' : 'versions are'} ${copies.join(', ')}`
        }
        case 'moved-twice': {
            const {others} = conflict
            return `${path}: moved to more than one place; the ${others.length === 1 ? 'other is' : 'others are'} ${others.join(', ')}`
        }
        case 'name-taken': {
            const {wanted, holder} = conflict
            return `${path}: renamed, because the name ${wanted} was taken by ${isInFolder(holder, wanted) ? 'a folder' : 'another sample'}`
        }
        case 'same-sample':
            return `${path}: the same audio came to this name from more than one machine, and is kept once`
        case 'edited-and-deleted':
            return `${path}: edited on one machine and deleted on another, so it was kept`
    }
}

export function conflictLines(conflicts: readonly Conflict[]): string[] {
    return conflicts.map(conflictLine)
}

/** What the owner can type about a conflict, each with what it is for. */
function choices(conflict: Conflict, typed: (file: LibraryPath) => string): string[] {
    const at = typed(conflict.path)
    const resolve = `sample-library resolve ${at}`
    switch (conflict.kind) {
        case 'edited-twice':
            return [`to keep every version: ${resolve}`, ...conflict.copies.map(typed).flatMap(copy => [
                `to delete the other version: sample-library rm ${copy}`,
                `to use the other version instead: sample-library rm ${at}`, `  and then: sample-library mv ${copy} ${at}`,
            ])]
        case 'moved-twice':
            return [`to leave it here: ${resolve}`,
                ...conflict.others.map(other => `to move it to the other place: sample-library mv ${at} ${typed(other)}`)]
        case 'name-taken':
            return [`to keep this name: ${resolve}`, `to give it another: sample-library mv ${at} <new path>`]
        case 'same-sample':
            return [`to take this off the list: ${resolve}`]
        case 'edited-and-deleted':
            return [`to keep it: ${resolve}`, `to delete it: sample-library rm ${at}`]
    }
}

const TITLES: Record<Conflict['kind'], string> = {
    'edited-twice': 'Edited twice: every version is kept, one under the name and the others beside it',
    'moved-twice': 'Moved twice: one of the places was used',
    'name-taken': 'Same name: one kept it and the other was renamed',
    'same-sample': 'Same sample: nothing to choose',
    'edited-and-deleted': 'Edited and deleted: the edit was kept',
}

const KINDS: readonly Conflict['kind'][] = ['edited-twice', 'moved-twice', 'name-taken', 'same-sample', 'edited-and-deleted']

/** One group for each kind there is, with every conflict of it, and what to type about the first. */
export function conflictGroups(conflicts: readonly Conflict[], typed: (file: LibraryPath) => string): string[] {
    if (conflicts.length === 0) {
        return []
    }
    const groups = KINDS.flatMap(kind => {
        const found = conflicts.filter(conflict => conflict.kind === kind)
        // A name with control characters is not printed as it is, so a command with it would name something else.
        const example = found.map(conflict => ({path: conflict.path, lines: choices(conflict, typed)}))
            .find(({lines}) => lines.every(line => plain(line) === line))
        return found.length === 0 ? [] : [
            `${TITLES[kind]} (${found.length}):`, ...conflictLines(found).map(line => `  ${line}`),
            ...example === undefined ? [] : [`    For ${example.path}, type`, ...example.lines.map(line => `      ${line}`)],
        ]
    })
    return [
        `Conflicts (${conflicts.length}): machines changed the same thing without knowing of one another. Every version is kept, and `
        + 'you can go on working. To accept what is shown, run sample-library resolve with the path of a sample or '
        + `a folder, or for the whole library: sample-library resolve ${typed('')} (this cannot be undone)`,
        ...groups,
    ]
}
