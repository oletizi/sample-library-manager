/** The history of the library as `log` shows it, reduced to what the owner asks for. */
import {copiedSampleAt, isConflictUnder} from "@/manager/conflicts"
import {isDeltaUnder, lastSeen} from "@/manager/deltas"
import {Journal} from "@/manager/journal/git-journal"
import {toLibraryPath} from "@/manager/paths"
import {Change, LibraryPath} from "@/manager/types"

export interface LogFilter {
    /** Changes to samples that were at or below this path before or after the change. */
    readonly path?: LibraryPath
    /** From this moment on. */
    readonly since?: Date
    /** Before this moment. */
    readonly until?: Date
    readonly limit?: number
    /** Changes made on the machine with this name, whatever the letter case, or this ID. */
    readonly machine?: string
}

function isSameName(one: string, other: string): boolean {
    return one.normalize('NFC').toLowerCase() === other.normalize('NFC').toLowerCase()
}

export function createLog(journal: Journal): (filter?: LogFilter) => Promise<readonly Change[]> {
    return async (filter = {}) => {
        const {since, until, limit = Infinity, machine: wantedMachine} = filter
        const wanted = filter.path === undefined ? undefined : toLibraryPath(filter.path)
        const copied = wanted === undefined ? null : await copiedSampleAt(journal, wanted)
        const isAbout = async ({id, settled = []}: Change, name: LibraryPath): Promise<boolean> =>
            settled.some(conflict => isConflictUnder(conflict, name))
            || (await journal.deltas(id)).some(delta => isDeltaUnder(delta, name) || lastSeen(delta).id === copied)
        const found: Change[] = []
        for (const change of await journal.changes()) {
            if (wanted !== undefined && change.kind === 'merge') {
                continue
            }
            if (found.length >= limit) {
                break
            }
            if ((since && change.at < since) || (until && change.at >= until)) {
                continue
            }
            if (wantedMachine !== undefined && change.machine !== wantedMachine
                && !isSameName(change.machineName, wantedMachine)) {
                continue
            }
            if (wanted === undefined || await isAbout(change, wanted)) {
                found.push(change)
            }
        }
        return found
    }
}
