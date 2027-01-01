/** `hold` and `release`: which folders of the library this machine has in its folder. */
import {libraryPath, UsageError} from "@/cli/args"
import {Context, done, Outcome} from "@/cli/context"
import {effectText, rulesLines} from "@/cli/holding-lines"
import {Holding} from "@/manager/holding/planner"
import {SampleLibrary} from "@/manager/sample-library"
import {LibraryPath, Plan} from "@/manager/types"

/** Null for `hold` without folders, which only shows what is held. The library folder itself stands for the whole library. */
export async function holdingFor({args: {positionals, only}, io}: Context, library: SampleLibrary, kind: Holding['kind']): Promise<Holding | null> {
    if (kind === 'hold' && positionals.length === 0) {
        if (only) {
            throw new UsageError('hold --only needs the folders to hold')
        }
        return null
    }
    const folders: LibraryPath[] = []
    for (const word of positionals) {
        folders.push(await libraryPath(word, library.folder, io.cwd))
    }
    return kind === 'hold' ? {kind, folders, only} : {kind, folders}
}

/** What the plan of another command does to the folder. On a machine that holds everything the plan itself says as much. */
export const effectLines = async (library: SampleLibrary, plan: Plan): Promise<string[]> =>
    (await library.holding()).length === 0 ? [] : [`  ${effectText(plan)}`]

export async function showHolding(library: SampleLibrary): Promise<Outcome> {
    const rules = await library.holding()
    return done(rules, rulesLines(rules))
}
