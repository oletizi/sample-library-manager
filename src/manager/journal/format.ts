import {ManagerError} from "@/manager/errors"
import {batchObjects, Git} from "@/manager/journal/git"

/**
 * The format of a journal. More belongs to it than what the files look like, since every machine works out itself how a
 * library with conflicts is shown, and refuses a history whose records say otherwise (`checkShown` in received-check.ts).
 * So none of the following can be altered without a new format, not even for the better, as machines with different
 * versions of this program would then refuse one another's changes:
 * - the text of records (record.ts), of conflict entries (conflict-record.ts) and of the metadata of a change
 *   (change-meta.ts), and which fields each kind of change has;
 * - the text of a machine's rules, which tell what folders it holds (holding/rules-file.ts), and that they are in
 *   `holdings/<ID of the machine>`. A machine that holds everything has no such file;
 * - who may write rules: a `hold` or `release`, which alters the file of its own machine and nothing else. It counts
 *   as writing them also if they stay the same;
 * - which rules of a machine count: those of all its `hold` and `release` changes that no other of them came after
 *   (journal/written-rules.ts). There are several only if the machine did not know of all that it had written, as when it
 *   was put back from a backup. Then it holds what any of them holds (holding/part.ts);
 * - which of these a merge has in the file of that machine: those of the one with the highest ID, as that change left
 *   them, even if neither parent has them so (merge/merge-holdings.ts, journal/merged-rules-check.ts);
 * - how rules follow folders that were moved since they were written, as every machine works that out itself for all of
 *   them (holding/follow.ts): which moves count, and in which order (journal/moves.ts, journal/order.ts). A `move` says
 *   what it moved where. An `undo` or `redo` moves back what the change in its `target` moved, unless it has a path.
 *   That change must be one that the undo or redo was made after;
 * - what a merge makes of two histories, and how the result is shown: which version keeps its name, and in which order
 *   names are given out (merge/merge.ts, merge/show.ts, merge/writes.ts, merge/settle.ts);
 * - the names of conflict copies (merge/conflict-names.ts): the words "(conflict ...)", 255 bytes at most when
 *   decomposed, an extension of 16 bytes at most, and names cut by code point;
 * - which paths there can be and which count as the same (`toLibraryPath` and `pathKey` in paths.ts), and so the longest
 *   name, 255 bytes when decomposed.
 */
export const FORMAT = '3\n'
const EARLIER_FORMATS: readonly string[] = ['1\n', '2\n']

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
    if (format !== undefined && EARLIER_FORMATS.includes(format)) {
        return `The journal ${where} was made by an earlier version of this program, in format ${format.trim()}, which this version does not read`
    }
    const later = /^([1-9][0-9]{0,8})\n$/.exec(format ?? '')
    return later === null ? `The journal ${where} is not in format ${FORMAT.trim()}, so it is damaged or not of this program`
        : `The journal ${where} was written by a newer version of this program, in format ${later[1]}. Update this program to use it`
}

/** Refuses a journal of our own that this program cannot read. */
export function requireFormat(format: string | undefined, dir: string): void {
    const problem = formatProblem(format, `at ${dir}`)
    if (problem !== null) {
        throw new ManagerError('BAD_RECORD', `${problem}. Nothing was changed`, ['format'])
    }
}
