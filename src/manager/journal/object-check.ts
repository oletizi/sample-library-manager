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
/** The bits for a bad object and for a missing one, of which the output tells. */
const TOLD = 3

const OBJECT = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g
/** A fault in one object. What follows can quote the object, and so say anything. */
const IN_OBJECT = /^(?:error|warning) in \w+ ([0-9a-f]{40})\b/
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

/** The objects that one line names, or null if it must be told whatever they are. */
function objectsIn(line: string): readonly string[] | null {
    const [, id] = IN_OBJECT.exec(line) ?? []
    if (id !== undefined) {
        return [id]
    }
    return OF_KEPT.test(line) ? null : line.match(OBJECT) ?? []
}

/** Leaves out what is said only of objects that are not in the history. */
function onlyOf(lines: readonly string[], history: ReadonlySet<string>): readonly string[] {
    const told: string[] = []
    // Git tells what went wrong in reading an object before it names the object.
    let unnamed: string[] = []
    for (const line of lines) {
        const objects = objectsIn(line)
        if (objects?.length === 0) {
            unnamed.push(line)
            continue
        }
        if (objects === null || objects.some(id => history.has(id))) {
            told.push(...unnamed, line)
        }
        unnamed = []
    }
    return [...told, ...unnamed]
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
    const told = history === null ? lines : onlyOf(lines, history)
    const isExplained = lines.length > 0 && (status & ~TOLD) === 0
    return isExplained && !Number.isNaN(status) ? told : [...told, `git fsck failed (${status})`]
}
