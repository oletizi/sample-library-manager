/** What the parts of a random session have in common. */
import {LibraryDeps} from "@/manager/sample-library"
import {ContentHash} from "@/manager/types"
import {Random} from "../manager/random"
import {Fleet, Station} from "./fleet"
import {Owners} from "./fleet-changes"
import {Holders} from "./fleet-holding"

/** How often each thing happened, so that the test can tell whether it tested anything. */
export type Tally = Record<string, number>

/** What there is about a sync. */
export interface Around {
    /** Done at the same time. */
    readonly meanwhile?: () => Promise<void>
    /** Whether the test does something to it, so that there may be trouble. */
    readonly isDisturbed?: boolean
    /** Whether a machine is changed while it runs. */
    readonly isChanged?: boolean
    /** Gives, once it is done, the audio that the test has damaged on its way to the machine that syncs. */
    readonly spoiled?: () => ReadonlySet<ContentHash>
}

/** What the parts of a session share. */
export interface SessionTools {
    readonly fleet: Fleet
    readonly random: Random
    readonly owners: Owners
    readonly holders: Holders
    names(some: Iterable<Station>): string
    note(step: string): void
    tell(what: string, by?: number): void
    /** Gives with how many machines there was trouble. */
    sync(from: Station, to: readonly Station[], deps?: Partial<LibraryDeps>, around?: Around): Promise<number>
    /** Waits for what the killed program has started, or goes on beside that as a hasty owner would. */
    afterKill(...stopped: readonly Station[]): Promise<string>
    /** The owner runs `check`, which finds just what is damaged of what the history names. Gives what it could not find. */
    findDamage(station: Station): Promise<readonly ContentHash[]>
}
