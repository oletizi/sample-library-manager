import {randomUUID} from "node:crypto"
import {access, readdir} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {historyOf} from "@/manager/journal/altered-files"
import {isMachineId} from "@/manager/journal/change-meta"
import {formatProblem, readFormat} from "@/manager/journal/format"
import {Git, NO_COMMIT} from "@/manager/journal/git"
import {BRANCH, CHECKED, hasText, RECEIVED} from "@/manager/journal/journal-reader"
import {checkReceived} from "@/manager/journal/received-check"
import {ChangeId} from "@/manager/types"

/** What git says of a history that is damaged, malformed or not there, as opposed to trouble in fetching it. */
const UNREADABLE = /^error: object [0-9a-f]+: |fsck error|corrupt|did not send all necessary objects|bad (?:tree )?object|unable to read|couldn't find remote ref/m

/** Git may use nothing but local files, whatever the settings of either journal say. */
const LOCAL_ONLY = ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always']
/** The same for the git that reads the other journal, which does not get our settings. */
const LOCAL_ONLY_ENV = {GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1'}

/** `advice` is what the owner can do about it. */
function refused(reason: string, advice: string, ...details: readonly string[]): ManagerError {
    return new ManagerError('JOURNAL_REFUSED', `${reason}. ${advice}`, details)
}

function bad(reason: string, ...details: readonly string[]): ManagerError {
    return refused(reason, 'Run sample-library check on that machine to see what is wrong with its history', ...details)
}

const ID_ADVICE = 'Every machine has an ID of its own, which is in machine.json in its library data'

/** Refuses a folder without a journal, and gives its absolute path, which git cannot take for an option or a URL. */
async function journalFolder(from: string): Promise<string> {
    const folder = path.resolve(from)
    try {
        await access(path.join(folder, 'HEAD'))
    } catch (e) {
        if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE'].includes(errorCode(e) ?? '')) {
            throw new ManagerError('NO_LIBRARY', `There is no journal at ${JSON.stringify(folder)}`, [folder])
        }
        throw e
    }
    // With .git in it, git would read that instead.
    if ((await readdir(folder)).includes('.git')) {
        throw bad(`${folder} is not a journal alone: it has a .git of its own`, folder)
    }
    if (await hasText(path.join(folder, 'shallow'))) {
        throw bad(`The journal at ${folder} is not whole: its history was cut off (git calls it shallow)`, folder)
    }
    if (await hasText(path.join(folder, 'info', 'grafts'))) {
        throw bad(`The journal at ${folder} does not show its real history: it has grafts, in info/grafts`, folder)
    }
    return folder
}

async function fetchTo(git: Git, folder: string, ref: string): Promise<void> {
    try {
        await git.run([...LOCAL_ONLY, '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-auto-gc',
            '--no-write-fetch-head', '--no-recurse-submodules', '--', folder, `+${BRANCH}:${ref}`], undefined, LOCAL_ONLY_ENV)
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'COMMAND_FAILED' && UNREADABLE.test(e.details[0] ?? '')) {
            throw bad(`The history of the journal at ${folder} cannot be read`, folder, ...e.details)
        }
        throw e
    }
}

async function lines(git: Git, args: readonly string[]): Promise<readonly string[]> {
    return (await git.text(args)).split('\n').filter(line => line !== '')
}

/** Refuses a history of which anything that is new to us cannot be read, or that is not of the same library. */
async function check(git: Git, folder: string, head: ChangeId, earlier: ChangeId | null): Promise<void> {
    if ((await git.text(['cat-file', '-t', head])).trim() !== 'commit') {
        throw bad(`The branch of the journal at ${folder} does not lead to a change`, folder)
    }
    const problem = formatProblem(await readFormat(git, head), folder)
    if (problem !== null) {
        throw new ManagerError('JOURNAL_REFUSED', problem, ['format'])
    }
    if ((await lines(git, ['rev-list', '--max-parents=0', BRANCH, head])).length !== 1) {
        throw refused(`The journal at ${folder} is not of the same library: its history begins with another change`,
            'Only machines whose libraries began as copies of one another can be merged', folder)
    }
    const history = await historyOf(git, head)
    if (earlier !== null && !history.has(earlier)) {
        throw refused(`The journal at ${folder} is older than what was received from that machine before, and lacks changes that `
            + 'it had then: perhaps it was restored from a backup',
            'On that machine, merge the changes of this machine into it first; then its own can be merged here', folder, earlier)
    }
    await checkReceived(git, CHECKED, head, history, 'whole-library')
}

/**
 * Fetches the head of the journal in a folder to the ref of the machine that it is of. Everything that comes with it
 * is checked while only a temporary ref leads to it, so whatever a ref of a machine leads to can be read. If anything
 * is wrong with it, it is JOURNAL_REFUSED and nothing is altered. `own` is the ID of this machine.
 */
export async function receiveHistory(git: Git, from: string, machine: string, own: string): Promise<ChangeId> {
    if (!isMachineId(machine)) {
        throw refused(`Not the ID of a machine: ${JSON.stringify(machine)}`, ID_ADVICE, machine)
    }
    // Later it would be asked whether that machine has lost changes, and the answer would be about another one.
    if (machine === own) {
        throw refused('The ID that was given for the other machine is the ID of this machine itself', ID_ADVICE, machine)
    }
    const folder = await journalFolder(from)
    const target = `${RECEIVED}/${machine}`
    const [earlier = null] = await lines(git, ['for-each-ref', '--format=%(objectname)', target])
    const ref = `refs/tmp/${randomUUID()}`
    try {
        await fetchTo(git, folder, ref)
        const head = (await git.text(['rev-parse', '--verify', ref])).trim()
        await check(git, folder, head, earlier)
        await git.run(['update-ref', '--stdin'],
            [`update ${target} ${head} ${earlier ?? NO_COMMIT}\ndelete ${ref} ${head}\n`])
        return head
    } catch (e) {
        // The first failure is the one to report, even if tidying up fails too.
        await git.run(['update-ref', '-d', ref]).catch(() => undefined)
        // What is read here for the first time is theirs, and so is the fault.
        throw e instanceof ManagerError && e.code === 'BAD_RECORD' ? bad(e.message, ...e.details) : e
    }
}
