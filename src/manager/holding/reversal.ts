/** Why a hold or release is not undone with `undo`, and what to type instead. */
import {ManagerError} from "@/manager/errors"
import {rulesFrom, RulesSource} from "@/manager/holding/part"
import {commandFor, Holding, wholePath, withCommands} from "@/manager/holding/planner"
import {isHeld, Rules, sameRules, withHeld} from "@/manager/holding/rules"
import {ancestors, pathKey} from "@/manager/paths"
import {Change, ChangeId, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

interface Step {
    readonly kind: Holding['kind']
    readonly folders: LibraryPath[]
}

/** The folders that the rules name and that have samples, outermost first; a command about any other is refused. */
function foldersIn(rules: Rules, records: ReadonlyMap<SampleId, SampleRecord>): readonly LibraryPath[] {
    const used = new Set(['', ...[...records.values()].filter(({deleted}) => !deleted).flatMap(({path}) => ancestors(pathKey(path)))])
    const byKey = new Map(['', ...rules.map(({folder}) => folder)].map(folder => [pathKey(folder), folder]))
    return [...byKey].filter(([key]) => used.has(key)).sort(([a], [b]) => a.length - b.length).map(([, folder]) => folder)
}

/** What makes the first rules into the second, without what changes nothing in the rules as they are now. */
function stepsBetween(from: Rules, to: Rules, now: Rules, records: ReadonlyMap<SampleId, SampleRecord>): readonly Step[] {
    const steps: Step[] = []
    let [reached, current] = [from, now]
    for (const folder of foldersIn([...from, ...to], records)) {
        const held = isHeld(to, folder)
        if (isHeld(reached, folder) === held) {
            continue
        }
        reached = withHeld(reached, [folder], held)
        const next = withHeld(current, [folder], held)
        if (!sameRules(next, current)) {
            const [kind, last] = [held ? 'hold' as const : 'release' as const, steps[steps.length - 1]]
            if (last?.kind === kind) {
                last.folders.push(folder)
            } else {
                steps.push({kind, folders: [folder]})
            }
        }
        current = next
    }
    return steps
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
    const [before, after, now] = [await rulesFrom(journal, machine, parent, head, records),
        await rulesFrom(journal, machine, id, head, records), await rulesFrom(journal, machine, head, head, records)]
    const steps = stepsBetween(after, before, now, records)
    const reason = `What a machine holds is not changed back with undo, and this change is a ${kind}`
    if (steps.length === 0) {
        return new ManagerError('NOTHING_TO_DO', `${reason}. Since then the folders that it was about were held or released again, so there is nothing left to reverse`, [id])
    }
    const inFolder = (name: LibraryPath): string => name === '' ? '.' : name.startsWith('-') ? `./${name}` : name
    const commands = steps.map(step => commandFor(step.kind, step.folders, machine === own ? wholePath(folder) : inFolder))
    return new ManagerError('NOTHING_TO_DO', machine === own ? withCommands(`${reason}. To reverse it, type`, commands)
        : withCommands(`${reason}. It is about the machine ${JSON.stringify(machineName)}. To reverse it, type this there, in its library folder`, commands), [id])
}
