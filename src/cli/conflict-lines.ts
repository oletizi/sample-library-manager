/** How conflicts between machines are put into words. */
import {Choice, choicesFor, Step, Surroundings} from "@/cli/conflict-choices"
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
            return `${path}: edited, or settled with resolve, on one machine and deleted on another, so it was kept`
    }
}

export function conflictLines(conflicts: readonly Conflict[]): string[] {
    return conflicts.map(conflictLine)
}

function commandOf(step: Step, typed: (file: LibraryPath) => string): string {
    const to = step.command !== 'mv' ? '' : step.to === null ? ' <new path>' : ` ${typed(step.to)}`
    return `sample-library ${step.command} ${typed(step.path)}${to}`
}

function choiceLines({label, steps}: Choice, typed: (file: LibraryPath) => string): string[] {
    return steps.map((step, n) => `${n === 0 ? label : '  and then'}: ${commandOf(step, typed)}`)
}

const TITLES: Record<Conflict['kind'], string> = {
    'edited-twice': 'Edited twice: every version is kept, one under the name and the others beside it',
    'moved-twice': 'Moved twice: one of the places was used',
    'name-taken': 'Same name: one kept it and the other was renamed',
    'same-sample': 'Same sample: nothing to choose',
    'edited-and-deleted': 'Edited or settled on one machine and deleted on another: it was kept',
}

const KINDS: readonly Conflict['kind'][] = ['edited-twice', 'moved-twice', 'name-taken', 'same-sample', 'edited-and-deleted']

/** What to type about the first conflict for which that can be printed. */
function exampleLines(found: readonly Conflict[], choicesOf: (conflict: Conflict) => readonly Choice[],
    typed: (file: LibraryPath) => string): string[] {
    // One at a time, as working out the choices goes through the whole library.
    for (const conflict of found) {
        const lines = choicesOf(conflict).flatMap(choice => choiceLines(choice, typed))
        // A name with control characters is not printed as it is, so a command with it would name something else.
        if (lines.every(line => plain(line) === line)) {
            return [`    For ${conflict.path}, type`, ...lines.map(line => `      ${line}`)]
        }
    }
    return []
}

/** One group for each kind there is, with every conflict of it, and what to type about the first. */
export function conflictGroups(conflicts: readonly Conflict[], around: Surroundings,
    typed: (file: LibraryPath) => string): string[] {
    if (conflicts.length === 0) {
        return []
    }
    const groups = KINDS.flatMap(kind => {
        const found = conflicts.filter(conflict => conflict.kind === kind)
        return found.length === 0 ? [] : [
            `${TITLES[kind]} (${found.length}):`, ...conflictLines(found).map(line => `  ${line}`),
            ...exampleLines(found, conflict => choicesFor(conflict, around), typed),
        ]
    })
    return [
        `Conflicts (${conflicts.length}): machines changed the same thing without knowing of one another. Every version is kept, and `
        + 'you can go on working. To accept what is shown, run sample-library resolve with the path of a sample or '
        + `a folder, or for the whole library: sample-library resolve ${typed('')} (this cannot be undone). `
        + 'It lists all that it accepts, and asks first if there are several',
        ...groups,
    ]
}
