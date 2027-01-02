/** How rsync is run, here and by our program on the other machine. Only with options that Apple's rsync and rsync 3 both have. */
import path from "node:path"
import {programForRsync} from "@/manager/addresses"
import {ManagerError} from "@/manager/errors"
import {CommandRunner} from "@/manager/process"
import {PeerLink} from "@/manager/sync/peer-link"
import {SOME_MISSING, transferFailure} from "@/manager/sync/ssh"
import {Content, ContentHash} from "@/manager/types"

/** What the other machine is asked for: to send files of its store, or to take files in. */
export type RsyncVerb = 'rsync-out' | 'rsync-in'

/** How many seconds may pass without anything moving. */
export const IDLE_S = 120

/** Apple's rsync says this when the time is over, but then waits until ssh ends, which it may never do. */
const STANDS_STILL = /error: poll: timeout/
/** Far more than rsync says about the files of one batch. */
const OUTPUT_LIMIT = 16 * 1024 * 1024

const DIGIT = '[0-9a-f]'
/**
 * Only files with the names of sound audio leave a store, whatever the list asks for that comes later: no damaged ones, and
 * nothing from outside. Links are left out, as no option says to send them.
 */
const ONLY_AUDIO = [`--include=/${DIGIT}${DIGIT}/`, `--include=/${DIGIT}${DIGIT}/${DIGIT.repeat(64)}`, '--exclude=*']

/**
 * What both rsyncs give to the one on the other side when they are run as below. Letters after an "e" tell only what theirs can do. A
 * time limit of 0 would be none at all, and rsync here could wait for ever. */
const COMMON = /^(-[rtR]+(e[0-9.]*[A-Za-z]*)?|--relative|--dirs|--ignore-existing|--timeout=[1-9][0-9]{0,5})$/
const FOR_SENDER = /^(--files-from=-|--from0)$/

const nameInStore = (hash: ContentHash): string => `${hash.slice(0, 2)}/${hash}`

/** A word as both rsyncs read it in the command for `-e`, which is not how a shell does. */
function rsyncWord(word: string): string {
    return `'${word.replace(/'/g, "''")}'`
}

/**
 * The words to start rsync with for another machine, in the folder that the verb is about. What that machine gives is
 * passed on, but only if it is what our own command there makes: others could remove files, follow links, or name other
 * folders and programs.
 */
export function serverArguments(verb: RsyncVerb, words: readonly string[]): readonly string[] {
    const isSending = verb === 'rsync-out'
    const start = isSending ? ['--server', '--sender'] : ['--server']
    const end = ['.', './']
    const options = words.slice(start.length, -end.length)
    const isOurs = words.length >= start.length + end.length
        && start.every((word, index) => words[index] === word)
        && end.every((word, index) => words[words.length - end.length + index] === word)
    const odd = options.find(option => !COMMON.test(option) && !(isSending && FOR_SENDER.test(option)))
    if (!isOurs || odd !== undefined) {
        throw new ManagerError('PEER_FAILED', `Not how rsync is started for ${verb}: ${JSON.stringify(odd ?? words.join(' '))}. See that both `
            + 'machines have the same version of sample-library, and that no setting there changes how rsync works', [...words])
    }
    // Apple's rsync does not tell the other side of its time limit.
    const limit = options.some(option => option.startsWith('--timeout=')) ? [] : [`--timeout=${IDLE_S}`]
    return [...isSending ? ONLY_AUDIO : [], ...limit, ...words]
}

/**
 * Moves audio between the folder and the other machine: out of its store, or into the place there where ours arrives.
 * Files that are in the target folder already stay as they are. Returns null if rsync was content, and otherwise what was
 * wrong and whether it went through the whole batch in spite of that. Neither says that anything was delivered.
 */
export async function moveFiles(
    {link, verb, folder, contents}: {link: PeerLink; verb: RsyncVerb; folder: string; contents: readonly Content[]},
    {runner, idleS}: {runner: CommandRunner; idleS: number}): Promise<{error: ManagerError; isThrough: boolean} | null> {
    const {peer, asker} = link
    const ssh = await link.ssh()
    const words = `peer ${verb} ${asker}`
    const command = `${peer.program} ${words}`
    const [here, there] = [`${path.resolve(folder)}/`, `${peer.address}:./`]
    let isThrough = false
    try {
        await runner.run('rsync', [
            '-rt', '--ignore-existing', '--files-from=-', `--timeout=${idleS}`, '-e', ssh.map(rsyncWord).join(' '),
            `--rsync-path=${programForRsync(peer.program)} ${words}`, ...verb === 'rsync-out' ? [there, here] : [here, there],
        ], {
            input: contents.map(({hash}) => `${nameInStore(hash)}\n`), maxOutput: OUTPUT_LIMIT, stopAt: STANDS_STILL,
            failure: failed => {
                isThrough = SOME_MISSING.includes(failed.status)
                return transferFailure(peer, command, idleS, failed)
            },
        })
        return null
    } catch (e) {
        if (e instanceof ManagerError) {
            return {error: e, isThrough}
        }
        throw e
    }
}
