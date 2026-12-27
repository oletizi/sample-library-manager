import {isUnder} from "@/manager/paths"
import {LibraryPath, RecordDelta, SampleRecord} from "@/manager/types"

/** The sample as the change left it, or as it was before if the change dropped it. */
export function lastSeen(delta: RecordDelta): SampleRecord {
    return delta.after ?? delta.before
}

/** Whether the sample was at or below the folder before or after the change. */
export function isDeltaUnder({before, after}: RecordDelta, folder: LibraryPath): boolean {
    return (after !== null && isUnder(after.path, folder)) || (before !== null && isUnder(before.path, folder))
}
