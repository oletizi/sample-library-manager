import {ManagerError} from "@/manager/errors"
import {historyOf, Parents} from "@/manager/journal/altered-files"
import {dateOf, isMachineId, parseMeta} from "@/manager/journal/change-meta"
import {FORMAT, formatProblem, readFormat} from "@/manager/journal/format"
import {Git, NO_COMMIT} from "@/manager/journal/git"
import {badHistory, fetchHistory, HistorySource, Origin, readingHistory, refused} from "@/manager/journal/history-source"
import {BRANCH, CHECKED, RECEIVED} from "@/manager/journal/journal-reader"
import {dropRef, isInboxRef, sweepRefs, temporaryRef} from "@/manager/journal/passing-refs"
import {faultsInNew} from "@/manager/journal/object-check"
import {checkReceived} from "@/manager/journal/received-check"
import {ChangeId} from "@/manager/types"

/** How many of what can be thousands. */
const FAULTS_TOLD = 10

const ID_ADVICE = 'Every machine has an ID of its own, which is in machine.json in its library data'

/** The machine that a history is of, and the one that receives it. */
export interface Parties {
    readonly machine: string
    /** The ID of this machine. */
    readonly own: string
}

function requireMachineId(machine: string): void {
    if (!isMachineId(machine)) {
        throw refused(`Not the ID of a machine: ${JSON.stringify(machine)}`, ID_ADVICE, machine)
    }
}

/** Later it would be asked whether that machine has lost changes, and the answer would be about another one. */
function requireOther({machine, own}: Parties): void {
    if (machine === own) {
        throw refused('The ID that was given for the other machine is the ID of this machine itself', ID_ADVICE, machine)
    }
}

async function lines(git: Git, args: readonly string[]): Promise<readonly string[]> {
    return (await git.text(args)).split('\n').filter(line => line !== '')
}

async function changeAt(git: Git, ref: string): Promise<ChangeId | null> {
    const [id = null] = await lines(git, ['for-each-ref', '--format=%(objectname)', ref])
    return id
}

/** Among the details if a history was refused because it lacks what the same machine had before. */
const OLDER = 'older'

/** Whether a history was refused for that reason, here or by another machine. */
export function isOlder(error: ManagerError): boolean {
    return error.code === 'JOURNAL_REFUSED' && error.details.includes(OLDER)
}

function requireNotOlder(history: Parents, earlier: ChangeId | null, {where, detail}: Origin): void {
    if (earlier !== null && !history.has(earlier)) {
        throw refused(`The journal ${where} is older than what was received from that machine before, and lacks changes that `
            + 'it had then: perhaps it was restored from a backup',
            'On that machine, merge the changes of this machine into it first; then its own can be merged here', detail, earlier, OLDER)
    }
}

/** Refuses a history with any new object that `problems` would tell of once it is ours. */
async function requireSoundObjects(git: Git, head: ChangeId, origin: Origin): Promise<void> {
    const known = await lines(git, ['for-each-ref', '--format=%(objectname)', BRANCH, RECEIVED])
    const faults = await readingHistory(origin, () => faultsInNew(git, head, known))
    if (faults.length > 0) {
        throw badHistory(`The history of the journal ${origin.where} cannot be read as git should have written it: ${faults[0]}`,
            origin.detail, ...faults.slice(0, FAULTS_TOLD))
    }
}

/** Refuses what is not a change in our format, and gives the first changes of its history. */
async function beginningsOf(git: Git, {where, detail}: Origin, head: ChangeId, ...ours: readonly string[]): Promise<readonly ChangeId[]> {
    if ((await git.text(['cat-file', '-t', head])).trim() !== 'commit') {
        throw badHistory(`The branch of the journal ${where} does not lead to a change`, detail)
    }
    const problem = formatProblem(await readFormat(git, head), where)
    if (problem !== null) {
        throw new ManagerError('JOURNAL_REFUSED', problem, ['format'])
    }
    return lines(git, ['rev-list', '--max-parents=0', ...ours, head])
}

/** Refuses a history of which anything that is new to us cannot be read, or that is not of the same library. */
async function check(git: Git, origin: Origin, head: ChangeId, earlier: ChangeId | null): Promise<Parents> {
    if ((await beginningsOf(git, origin, head, BRANCH)).length !== 1) {
        throw refused(`The journal ${origin.where} is not of the same library: its history begins with another change`,
            'Only machines whose libraries began as copies of one another can be merged', origin.detail)
    }
    const history = await historyOf(git, head)
    requireNotOlder(history, earlier, origin)
    await requireSoundObjects(git, head, origin)
    await checkReceived(git, CHECKED, head, history, 'whole-library')
    return history
}

/** What is read here for the first time is theirs, and so is the fault. */
async function blamingThem<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work()
    } catch (e) {
        throw e instanceof ManagerError && e.code === 'BAD_RECORD' ? badHistory(e.message, ...e.details) : e
    }
}

/**
 * Checks a history and keeps it at the ref of its machine, which was at `earlier` before the history was got. If
 * another process has received something newer from that machine meanwhile, that stays.
 */
async function checkAndKeep(git: Git, origin: Origin, head: ChangeId, target: string, earlier: ChangeId | null): Promise<void> {
    const history = await blamingThem(() => check(git, origin, head, earlier))
    for (let before = earlier; ;) {
        try {
            await git.run(['update-ref', '--stdin'], [`update ${target} ${head} ${before ?? NO_COMMIT}\n`])
            return
        } catch (e) {
            const now = await changeAt(git, target)
            if (now === before) {
                throw e
            }
            if (now !== null && (await historyOf(git, now)).has(head)) {
                return
            }
            requireNotOlder(history, now, origin)
            before = now
        }
    }
}

/**
 * Fetches the head of another machine's journal to the ref of that machine. Everything that comes with it is checked
 * while only a temporary ref leads to it, so whatever a ref of a machine leads to can be read. If anything is wrong
 * with it, it is JOURNAL_REFUSED and nothing is altered.
 */
export async function receiveHistory(git: Git, from: HistorySource, parties: Parties, now: Date): Promise<ChangeId> {
    requireMachineId(parties.machine)
    requireOther(parties)
    await sweepRefs(git, now)
    const target = `${RECEIVED}/${parties.machine}`
    const earlier = await changeAt(git, target)
    const ref = temporaryRef(now)
    try {
        const origin = await fetchHistory(git, from, ref)
        const head = (await git.text(['rev-parse', '--verify', ref])).trim()
        await checkAndKeep(git, origin, head, target, earlier)
        return head
    } finally {
        await dropRef(git, ref)
    }
}

/** The same for what the other machine has delivered to a ref of our inbox, which is removed in any case. */
export async function acceptHistory(git: Git, ref: string, parties: Parties, now: Date): Promise<ChangeId> {
    const {machine} = parties
    requireMachineId(machine)
    if (!isInboxRef(ref, machine)) {
        throw refused(`${JSON.stringify(ref)} is not a place where the machine ${machine} delivers its changes`,
            'Sync with that machine again', ref)
    }
    try {
        requireOther(parties)
        await sweepRefs(git, now, ref)
        const target = `${RECEIVED}/${machine}`
        const earlier = await changeAt(git, target)
        const head = await changeAt(git, ref)
        if (head === null) {
            throw new ManagerError('NOT_FOUND', `The machine ${machine} has delivered nothing at ${ref}`, [ref])
        }
        await checkAndKeep(git, {where: `delivered by the machine ${machine}`, detail: machine}, head, target, earlier)
        return head
    } finally {
        await dropRef(git, ref)
    }
}

/** Refuses a first change other than the one that every new journal begins with. */
async function checkFirst(git: Git, first: ChangeId): Promise<void> {
    const [seconds, ...message] = (await git.text(['show', '-s', '--no-show-signature', '--encoding=UTF-8', '--format=%ct%n%B', first]))
        .split('\n')
    dateOf(first, seconds)
    const {kind} = parseMeta(first, message.join('\n'))
    const files = await lines(git, ['ls-tree', '--format=%(objectmode) %(path)', first])
    if (kind !== 'init' || files.join('\n') !== '100644 format' || await readFormat(git, first) !== FORMAT) {
        throw new ManagerError('BAD_RECORD', `The first change ${first} is not the beginning of a library`, [first])
    }
}

/** Fetches the head of another journal to the branch of ours, which has no change yet, after all the same checks. */
export async function beginFrom(git: Git, from: HistorySource, now: Date): Promise<ChangeId> {
    const ref = temporaryRef(now)
    try {
        const origin = await fetchHistory(git, from, ref)
        const head = (await git.text(['rev-parse', '--verify', ref])).trim()
        await blamingThem(async () => {
            const [first, ...others] = await beginningsOf(git, origin, head)
            if (others.length > 0) {
                throw badHistory(`The history of the journal ${origin.where} has more than one beginning`, origin.detail)
            }
            await requireSoundObjects(git, head, origin)
            await checkFirst(git, first)
            await checkReceived(git, [first], head, await historyOf(git, head), 'whole-library')
        })
        await git.run(['update-ref', '--stdin'], [`update ${BRANCH} ${head} ${NO_COMMIT}\n`])
        return head
    } finally {
        await dropRef(git, ref)
    }
}
