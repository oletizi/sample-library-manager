/** How long a sync waits, and how much it moves at once. */
import type {TransferLimits} from "@/manager/sync/audio-transfer"
import type {AnswerLimits} from "@/manager/sync/peer-link"

const MINUTE = 60_000

export interface SyncLimits {
    readonly answers?: AnswerLimits
    readonly transfer?: TransferLimits
    /** How many milliseconds a fetch or push of history may take in all. */
    readonly gitMs?: number
    /** How many milliseconds to wait until another command is done with the library. */
    readonly lockMs?: number
}

/** A journal is small beside audio. Whatever takes longer than this hangs, or the line is too slow to be of use. */
export const GIT_MS = 30 * MINUTE
/** Taking in a large folder can take that long. */
export const LOCK_MS = 30 * MINUTE
/** For one batch of audio that another machine reads to confirm it: a slow disk needs a while for 1 GiB, or for one large file. */
export const CONFIRM_MS = 30 * MINUTE
