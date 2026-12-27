/** Refs that hold on to a history only while it is looked at. Nothing that they lead to counts as known. */
import {randomUUID} from "node:crypto"
import {ManagerError} from "@/manager/errors"
import {isMachineId} from "@/manager/journal/change-meta"
import {Git} from "@/manager/journal/git"
import {UUID} from "@/manager/record"

const TEMPORARY = 'refs/tmp'
/** Where other machines deliver, each below its own ID. */
const INBOX = 'refs/inbox'
/** Longer than any process takes with such a ref. */
const KEPT_SECONDS = 24 * 60 * 60

const secondsOf = (now: Date): number => Math.floor(now.getTime() / 1000)

/** Begins with when it was made, which git does not tell of a ref. */
const newName = (now: Date): string => `${secondsOf(now)}-${randomUUID()}`

/** When a ref was made, or null if its name does not say so, as with those of an earlier version of this program. */
function madeAt(name: string): number | null {
    const [, seconds, id] = /^(\d{1,12})-(.+)$/.exec(name) ?? []
    return id !== undefined && UUID.test(id) ? Number(seconds) : null
}

export function temporaryRef(now: Date): string {
    return `${TEMPORARY}/${newName(now)}`
}

/** A new ref for the machine with this ID to deliver to. `now` is by the clock of the machine that has the inbox. */
export function inboxRef(machine: string, now: Date): string {
    if (!isMachineId(machine)) {
        throw new ManagerError('PEER_FAILED', `Not the ID of a machine: ${JSON.stringify(machine)}`, [machine])
    }
    return `${INBOX}/${machine}/${newName(now)}`
}

/** Whether `inboxRef` could have made this for that machine. */
export function isInboxRef(ref: string, machine: string): boolean {
    const folder = `${INBOX}/${machine}/`
    return isMachineId(machine) && ref.startsWith(folder) && madeAt(ref.slice(folder.length)) !== null
}

/** Never fails: a ref that stays is harmless, and is swept later. So the error of the work before it is not hidden. */
export async function dropRef(git: Git, ref: string, at?: string): Promise<void> {
    await git.run(['update-ref', '--no-deref', '-d', ref, ...at === undefined ? [] : [at]]).catch(() => undefined)
}

/** Removes what processes that were killed have left. `now` is by this machine's clock, and `inUse` stays whatever its age. */
export async function sweepRefs(git: Git, now: Date, inUse?: string): Promise<void> {
    const out = await git.text(['for-each-ref', '--format=%(objectname) %(refname)', TEMPORARY, INBOX])
    for (const line of out.split('\n').filter(text => text !== '')) {
        const space = line.indexOf(' ')
        const ref = line.slice(space + 1)
        const made = madeAt(ref.slice(ref.lastIndexOf('/') + 1))
        if (ref !== inUse && (made === null || made < secondsOf(now) - KEPT_SECONDS)) {
            await dropRef(git, ref, line.slice(0, space))
        }
    }
}
