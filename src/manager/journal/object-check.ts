/**
 * What git finds wrong with the objects of a journal. What a machine takes in is held to the same standard as what it has:
 * whatever git would tell of an object, if only as a warning, is a fault. Once it is in the history it stays there.
 */
import {ManagerError} from "@/manager/errors"
import {Git} from "@/manager/journal/git"
import {ChangeId} from "@/manager/types"

/** These run through a shell, since git tells much of it on stderr, which is only returned on failure. */
const UNPACK = '!git unpack-objects --strict -q 2>&1'
/** The status is told as text, so that no output is cut short for a failure. */
const FSCK = '!git fsck --full --no-progress --no-dangling 2>&1; echo "status $?"'
/** The bits for a bad and for a missing object. Lines of the output tell of each. */
const TOLD = 3
/** The bit for trouble with a pack, which git also sets for a bad object that is in one. */
const IN_PACK = 4

const OBJECT = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g
/** A fault in one object. What follows can quote the object, and so say anything. */
const IN_OBJECT = /^(error|warning) in (\w+) ([0-9a-f]{40})\b/
/** Git first tells why it cannot read a folder, on a line without a name, and then one of these. */
const UNREAD_FOLDER = /^error in tree [0-9a-f]{40}: (?:badTree: |broken links$)/
/** About a ref that is kept, or about a pack, which can hold objects of any history. */
const OF_KEPT = /^\w+: (?:HEAD|refs\/(?:heads|machines)\/)|\/pack-[0-9a-f]{40}/

const linesOf = (out: Buffer): readonly string[] => out.toString().split('\n').filter(line => line !== '')

/**
 * Has git check every object that `head` leads to and `known` do not, and returns what it says. They need not be new to
 * git: a delivery that was refused leaves its objects here, and a fetch then passes over them. Git fails for the worst
 * faults, but only mentions others, such as a file mode that it does not use.
 */
export async function faultsInNew(git: Git, head: ChangeId, known: readonly ChangeId[]): Promise<readonly string[]> {
    const pack = await git.run(['pack-objects', '--revs', '--stdout', '-q'],
        [[head, ...known.map(id => `^${id}`), ''].join('\n')])
    // All of it is here already, so this writes nothing.
    return linesOf(await git.run(['-c', `alias.unpack-merged=${UNPACK}`, 'unpack-merged'], [pack]))
}

/**
 * How many of the lines after a message still belong to it. Git quotes settings from a blob as they are, and a line break
 * in one makes several lines, which can say anything. Only what the blob really holds is taken for such a quote.
 */
async function quotedAfter(git: Git, message: string, blob: string, next: readonly string[]): Promise<number> {
    let settings: string
    try {
        settings = await git.text(['config', `--blob=${blob}`, '--list', '-z'])
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'COMMAND_FAILED') {
            return 0
        }
        throw e
    }
    const lengths = settings.split('\0').map(setting => {
        // The name of the setting is on a line of its own, and empty lines are not among those told.
        const [, first, ...others] = setting.split('\n')
        const rest = others.filter(line => line !== '')
        return message.endsWith(`: ${first}`) && rest.every((line, index) => line === next[index]) ? rest.length : 0
    })
    return Math.max(...lengths)
}

interface Sorted {
    readonly told: readonly string[]
    /** Whether an error in an object was left out, which can be why git speaks of trouble with a pack. */
    readonly hasOtherError: boolean
}

/** Leaves out what is said only of objects that are not in the history. */
async function sortOut(git: Git, lines: readonly string[], history: ReadonlySet<string>): Promise<Sorted> {
    const told: string[] = []
    let hasOtherError = false
    // Git tells what went wrong in reading an object before it names the object.
    let unnamed: string[] = []
    for (let at = 0; at < lines.length; at++) {
        const line = lines[at]
        const [, kind, type, id] = IN_OBJECT.exec(line) ?? []
        if (id !== undefined) {
            // What was said just before is about this object only if that is a folder which git could not read.
            told.push(...!history.has(id) && UNREAD_FOLDER.test(line) ? unnamed.slice(0, -1) : unnamed)
            unnamed = []
            if (history.has(id)) {
                told.push(line)
            } else {
                hasOtherError ||= kind === 'error'
                at += type === 'blob' ? await quotedAfter(git, line, id, lines.slice(at + 1)) : 0
            }
            continue
        }
        const objects = line.match(OBJECT) ?? []
        if (OF_KEPT.test(line) || objects.some(object => history.has(object))) {
            told.push(...unnamed, line)
            unnamed = []
        } else if (objects.length === 0) {
            unnamed.push(line)
        } else {
            unnamed = []
        }
    }
    return {told: [...told, ...unnamed], hasOtherError}
}

/** Every object that the refs lead to, or null if git cannot tell, since one of them is missing or damaged. */
async function objectsOf(git: Git, refs: readonly string[]): Promise<ReadonlySet<string> | null> {
    try {
        return new Set(linesOf(await git.run(['rev-list', '--objects', ...refs])).map(line => line.split(' ', 1)[0]))
    } catch (e) {
        if (e instanceof ManagerError && e.code === 'COMMAND_FAILED') {
            return null
        }
        throw e
    }
}

/**
 * What git fsck finds wrong with the history that the refs lead to. The objects of a refused history stay in the journal,
 * and no fault of theirs is one of the journal. Only if there is something to tell is it asked whose it is.
 */
export async function faultsInHistory(git: Git, refs: readonly string[]): Promise<readonly string[]> {
    const out = linesOf(await git.run(['-c', `alias.fsck-merged=${FSCK}`, 'fsck-merged']))
    const status = Number(/^status (\d+)$/.exec(out[out.length - 1] ?? '')?.[1] ?? NaN)
    const lines = out.slice(0, -1)
    if (status === 0 && lines.length === 0) {
        return []
    }
    const history = await objectsOf(git, refs)
    const {told, hasOtherError} = history === null ? {told: lines, hasOtherError: false} : await sortOut(git, lines, history)
    // Damage to a pack always gives a line too. If none is told, the trouble is only that a refused object is in one.
    const explained = told.length === 0 && hasOtherError ? TOLD | IN_PACK : TOLD
    const isExplained = lines.length > 0 && !Number.isNaN(status) && (status & ~explained) === 0
    return isExplained ? told : [...told, `git fsck failed (${status})`]
}
