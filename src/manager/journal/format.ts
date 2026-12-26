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

export function requireFormat(format: string | undefined, dir: string): void {
    if (format === EARLIER_FORMAT) {
        throw new ManagerError('BAD_RECORD', `The journal at ${dir} was made by an earlier version of this program, `
            + 'in format 1, which this version does not read. Nothing was changed.', ['format'])
    }
    if (format !== FORMAT) {
        throw new ManagerError('BAD_RECORD', `The journal at ${dir} is not in format 2`, ['format'])
    }
}
