/** Why a hold or release is not undone with `undo`, and what to type instead. */
import {ManagerError} from "@/manager/errors"
import {partFrom, RulesSource} from "@/manager/holding/part"
import {commandFor, Holding, wholePath, withCommands} from "@/manager/holding/planner"
import {isHeld, Rules, sameRules, withHeld} from "@/manager/holding/rules"
import {ancestors, isUnder, pathKey} from "@/manager/paths"
import {Change, ChangeId, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

interface Step {
    readonly kind: Holding['kind']
    readonly folders: LibraryPath[]
}

/** The folders that the rules name, and the whole library, outermost first. */
function foldersIn(rules: Rules): readonly LibraryPath[] {
    const byKey = new Map(['', ...rules.map(({folder}) => folder)].map(folder => [pathKey(folder), folder]))
    return [...byKey].sort(([a], [b]) => a.length - b.length).map(([, folder]) => folder)
}

/**
 * What makes the first rules into the second, without what changes nothing in the rules as they are now. `leftOut` are the folders for
 * which a command would be refused, as they have neither samples nor a rule by then.
 */
export function stepsBetween(from: Rules, to: Rules, now: Rules, records: ReadonlyMap<SampleId, SampleRecord>):
    {readonly steps: readonly Step[]; readonly leftOut: readonly LibraryPath[]} {
    const used = new Set(['', ...[...records.values()].filter(({deleted}) => !deleted).flatMap(({path}) => ancestors(pathKey(path)))])
    const [steps, leftOut]: [Step[], LibraryPath[]] = [[], []]
    let [reached, current] = [from, now]
    /** The rules that the last of the commands finds. */
    let found = now
    for (const folder of foldersIn([...from, ...to])) {
        const held = isHeld(to, folder)
        if (isHeld(reached, folder) === held) {
            continue
        }
        const next = withHeld(current, [folder], held)
        if (!sameRules(next, current)) {
            const [kind, last] = [held ? 'hold' as const : 'release' as const, steps[steps.length - 1]]
            const isSame = last?.kind === kind
            const isRuled = (isSame ? found : current).some(rule => isUnder(rule.folder, folder))
            if (!used.has(pathKey(folder)) && !isRuled) {
                leftOut.push(folder)
                continue
            }
            if (isSame) {
                last.folders.push(folder)
            } else {
                found = current
                steps.push({kind, folders: [folder]})
            }
        }
        reached = withHeld(reached, [folder], held)
        current = next
    }
    return {steps, leftOut}
}

export interface ReversalInput {
    readonly head: ChangeId
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    /** The ID of this machine, and its sample folder. */
    readonly machine: string
    readonly folder: string
}

/** The refusal to undo a hold or release, with the commands that reverse it by the names that the folders have now. */
export async function noUndoOf({id, kind, machine, machineName, parents: [parent]}: Change, journal: RulesSource,
    {head, records, machine: own, folder}: ReversalInput): Promise<ManagerError> {
    const [{rules: before}, {rules: after}, {rules: now}] = [await partFrom(journal, machine, parent, head, records),
        await partFrom(journal, machine, id, head, records), await partFrom(journal, machine, head, head, records)]
    const {steps, leftOut} = stepsBetween(after, before, now, records)
    const names = leftOut.map(name => JSON.stringify(name)).join(', ')
    const reason = `What a machine holds is not changed back with undo, and this change is a ${kind}${leftOut.length === 0 ? ''
        : `. ${names} ${leftOut.length === 1 ? 'has' : 'have'} no samples now, so there is nothing to hold or release in it until it has some again`}`
    if (steps.length === 0 && leftOut.length > 0) {
        return new ManagerError('NOTHING_TO_DO', reason, [id])
    }
    if (sameRules(before, after)) {
        // Such as one that only settled which of several choices counts.
        return new ManagerError('NOTHING_TO_DO', `${reason}. It altered nothing of what is held, so there is nothing to reverse`, [id])
    }
    if (steps.length === 0) {
        return new ManagerError('NOTHING_TO_DO', `${reason}. Since then the folders that it was about were held or released again, so there is nothing left to reverse`, [id])
    }
    const inFolder = (name: LibraryPath): string => name === '' ? '.' : name.startsWith('-') ? `./${name}` : name
    const commands = steps.map(step => commandFor(step.kind, step.folders, machine === own ? wholePath(folder) : inFolder))
    return new ManagerError('NOTHING_TO_DO', machine === own ? withCommands(reason, 'To reverse it, type', commands)
        : withCommands(`${reason}. It is about the machine ${JSON.stringify(machineName)}`, 'To reverse it, type this there, in its library folder', commands), [id])
}
