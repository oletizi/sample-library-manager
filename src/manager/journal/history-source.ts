/** Getting the history of another machine's journal to a ref of ours, and ours to a ref of its inbox. */
import {access, readdir} from "node:fs/promises"
import path from "node:path"
import {requireAddress, shellWord} from "@/manager/addresses"
import {ManagerError} from "@/manager/errors"
import {errorCode} from "@/manager/files"
import {Git, GitLimits} from "@/manager/journal/git"
import {BRANCH, hasText} from "@/manager/journal/journal-reader"
import {ChangeId} from "@/manager/types"

/** A journal on another machine. `ssh` is the command to run with its options, one word each. */
export interface SshJournal {
    readonly address: string
    /** The absolute path of the journal there. */
    readonly journal: string
    readonly ssh: readonly string[]
    /** When the git that connects is stopped, and what its failures mean; without it, it may take for ever. */
    readonly limits?: GitLimits
}

export type HistorySource = {readonly kind: 'folder'; readonly folder: string} | {readonly kind: 'ssh'} & SshJournal

/** Where a history came from, for messages. */
export interface Origin {
    /** Follows "The journal". */
    readonly where: string
    readonly detail: string
}

/** What git says of a history that is damaged, malformed or not there, as opposed to trouble in fetching it. */
export const UNREADABLE = /^error: object [0-9a-f]+: |fsck error|corrupt|did not send all necessary objects|bad (?:tree )?object|unable to read|couldn't find remote ref/m

/** Git may use nothing but local files, whatever the settings of either journal say. */
const LOCAL_ONLY = ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always']
/** The same for the git that reads the other journal, which does not get our settings. */
const LOCAL_ONLY_ENV = {GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1'}

/** Git on the other machine, with neither the settings of its owner nor hooks. */
const GIT_THERE = 'env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null'

/** `advice` is what the owner can do about it. */
export function refused(reason: string, advice: string, ...details: readonly string[]): ManagerError {
    return new ManagerError('JOURNAL_REFUSED', `${reason}. ${advice}`, details)
}

export function badHistory(reason: string, ...details: readonly string[]): ManagerError {
    return refused(reason, 'Run sample-library check on that machine to see what is wrong with its history', ...details)
}

/** Does work with git that reads what came, and tells a history that cannot be read from other trouble. */
export async function readingHistory<T>({where, detail}: Origin, work: () => Promise<T>): Promise<T> {
    try {
        return await work()
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'COMMAND_FAILED' && e.details.some(said => UNREADABLE.test(said))) {
            throw badHistory(`The history of the journal ${where} cannot be read`, detail, ...e.details)
        }
        throw e
    }
}

/** Refuses a journal that git would not hand on as it is: another one within it, or a history that is not whole. */
export async function requireWhole(folder: string): Promise<void> {
    // With .git in it, git would read that instead.
    if ((await readdir(folder)).includes('.git')) {
        throw badHistory(`${folder} is not a journal alone: it has a .git of its own`, folder)
    }
    if (await hasText(path.join(folder, 'shallow'))) {
        throw badHistory(`The journal at ${folder} is not whole: its history was cut off (git calls it shallow)`, folder)
    }
    if (await hasText(path.join(folder, 'info', 'grafts'))) {
        throw badHistory(`The journal at ${folder} does not show its real history: it has grafts, in info/grafts`, folder)
    }
}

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
    await requireWhole(folder)
    return folder
}

/** The journal as git takes it. Git quotes the path for the shell there itself. */
function sshLocation({address, journal}: SshJournal): string {
    requireAddress(address)
    if (!journal.startsWith('/') || journal.includes('\0')) {
        throw new ManagerError('PEER_FAILED', `Not the full path of a journal: ${JSON.stringify(journal)}`, [journal])
    }
    // After "//" git would take the address for a protocol, and what follows for the host.
    return `${address}:${journal.replace(/^\/+/, '/')}`
}

/** Git runs the command through a shell, so each word is quoted. */
function sshEnvironment({ssh}: SshJournal): Record<string, string> {
    return {
        GIT_ALLOW_PROTOCOL: 'ssh',
        GIT_NO_LAZY_FETCH: '1',
        GIT_SSH_COMMAND: ssh.map(shellWord).join(' '),
        // Or git would first connect only to find out which program that is.
        GIT_SSH_VARIANT: 'ssh',
    }
}

/** Fetches the branch of a journal to a ref of ours. Git checks the objects that come, but nothing else is checked. */
export async function fetchHistory(git: Git, source: HistorySource, ref: string): Promise<Origin> {
    const fetchFrom = async (from: string, options: readonly string[], more: readonly string[],
                             env: Record<string, string>, limits?: GitLimits): Promise<Origin> => {
        const origin = {where: `at ${from}`, detail: from}
        await readingHistory(origin, () => git.run([...options, '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags',
            '--no-auto-gc', '--no-write-fetch-head', '--no-recurse-submodules', ...more, '--', from, `+${BRANCH}:${ref}`],
        undefined, env, limits))
        return origin
    }
    return source.kind === 'folder'
        ? fetchFrom(await journalFolder(source.folder), LOCAL_ONLY, [], LOCAL_ONLY_ENV)
        : fetchFrom(sshLocation(source), [], [`--upload-pack=${GIT_THERE} upload-pack`], sshEnvironment(source), source.limits)
}

/** Pushes one change, with all that it leads to, to a new ref of another machine's journal. */
export async function pushHistory(git: Git, head: ChangeId, to: SshJournal, ref: string): Promise<void> {
    await git.run(['push', '--quiet', '--no-follow-tags', '--no-recurse-submodules',
        `--receive-pack=${GIT_THERE} -c receive.fsckObjects=true -c receive.autogc=false receive-pack`,
        '--', sshLocation(to), `${head}:${ref}`], undefined, sshEnvironment(to), to.limits)
}
