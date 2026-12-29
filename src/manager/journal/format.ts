import {ManagerError} from "@/manager/errors"
import {batchObjects, Git} from "@/manager/journal/git"

/**
 * The format of a journal. More belongs to it than what the files look like, since every machine works out itself how a
 * library with conflicts is shown, and refuses a history whose records say otherwise (`checkShown` in received-check.ts).
 * So none of the following can be altered without a new format, not even for the better, as machines with different
 * versions of this program would then refuse one another's changes:
 * - the text of records (record.ts), of conflict entries (conflict-record.ts) and of the metadata of a change
 *   (change-meta.ts), and which fields each kind of change has;
 * - what a merge makes of two histories, and how the result is shown: which version keeps its name, and in which order
 *   names are given out (merge/merge.ts, merge/show.ts, merge/writes.ts, merge/settle.ts);
 * - the names of conflict copies (merge/conflict-names.ts): the words "(conflict ...)", 255 bytes at most when
 *   decomposed, an extension of 16 bytes at most, and names cut by code point;
 * - which paths there can be and which count as the same (`toLibraryPath` and `pathKey` in paths.ts), and so the longest
 *   name, 255 bytes when decomposed.
 */
export const FORMAT = '2\n'
const EARLIER_FORMAT = '1\n'

/** The text of the format file, as it was after a change or at the head of a branch. */
export async function readFormat(git: Git, at: string): Promise<string | undefined> {
    const [format] = batchObjects(await git.run(['cat-file', '--batch'], [`${at}:format\n`]))
    return format?.toString()
}

/** Why this program cannot read a journal in that format, or null if it can. `where` follows "The journal". */
export function formatProblem(format: string | undefined, where: string): string | null {
    if (format === FORMAT) {
        return null
    }
    if (format === EARLIER_FORMAT) {
        return `The journal ${where} was made by an earlier version of this program, in format 1, which this version does not read`
    }
    const later = /^([1-9][0-9]{0,8})\n$/.exec(format ?? '')
    return later === null ? `The journal ${where} is not in format 2, so it is damaged or not of this program`
        : `The journal ${where} was written by a newer version of this program, in format ${later[1]}. Update this program to use it`
}

/** Refuses a journal of our own that this program cannot read. */
export function requireFormat(format: string | undefined, dir: string): void {
    const problem = formatProblem(format, `at ${dir}`)
    if (problem !== null) {
        throw new ManagerError('BAD_RECORD', `${problem}. Nothing was changed`, ['format'])
    }
}
