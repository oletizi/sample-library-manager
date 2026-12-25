import {ManagerError} from "@/manager/errors"
import {batchObjects, Git} from "@/manager/journal/git"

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
