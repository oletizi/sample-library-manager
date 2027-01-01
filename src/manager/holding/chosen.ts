/** The folders that a machine chooses when it joins a library, before it has anything of that. */
import {ManagerError} from "@/manager/errors"
import {partWith} from "@/manager/holding/part"
import {findFolder, HeldLibrary, Holding, holdingDelta, summaryOf} from "@/manager/holding/planner"
import {onlyHeld, sameRules} from "@/manager/holding/rules"
import {ShownDelta} from "@/manager/merge/types"
import {toLibraryPath} from "@/manager/paths"
import {ChangeMeta, LibraryPath} from "@/manager/types"

/** Folders as they were typed, each once. Null if none was, so that the machine is to have the whole library. */
export const chosenFolders = (typed: readonly string[] = []): readonly LibraryPath[] | null =>
    typed.length === 0 ? null : [...new Set(typed.map(toLibraryPath))]

/** Whether both choose the same, in whatever order and letters. */
export const isSameChoice = (one: readonly LibraryPath[] | null, other: readonly LibraryPath[] | null): boolean =>
    one === null || other === null ? one === other : sameRules(onlyHeld(one), onlyHeld(other))

export const namesOf = (folders: readonly LibraryPath[]): string => folders.map(folder => JSON.stringify(folder)).join(', ')

/** The first change that a machine makes: that it holds only these folders. Refuses what is no folder with samples in it. */
export function planChoice(folders: readonly LibraryPath[], machine: string, {records, folder}: Pick<HeldLibrary, 'records' | 'folder'>):
    {readonly meta: ChangeMeta; readonly delta: ShownDelta} {
    const part = partWith([])
    const live = part.of(records)
    const spelled = folders.map(wanted => {
        const {name, single} = findFolder(wanted, live, [])
        if (single !== null) {
            throw new ManagerError('BAD_PATH', `Only whole folders can be held, and ${JSON.stringify(single)} is a single sample. ${name === ''
                ? 'There is no other folder around it than the library, which is held without --hold' : `The folder around it is ${JSON.stringify(name)}`}`, [single])
        }
        return name
    })
    const operation: Holding = {kind: 'hold', folders: [...new Set(spelled)], only: true}
    const {delta, affected} = holdingDelta(operation, machine, {records, part, isArchive: false, folder}, [])
    return {delta, meta: {version: 1, kind: 'hold', machine, summary: summaryOf(operation, operation.folders, affected)}}
}
