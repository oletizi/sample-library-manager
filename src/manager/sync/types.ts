import {Rules} from "@/manager/holding/rules"
import {ChangeId, ContentHash, LibraryPath} from "@/manager/types"

/** `program` is the shell command that starts sample-library there, such as "/opt/node/bin/node /srv/app/dist/cli/main.js". */
export interface PeerAddress { readonly address: string; readonly program: string }
export interface MachineIdentity { readonly id: string; readonly name: string; readonly archive: boolean }
export interface Hello {
    readonly protocol: 2
    readonly format: string                  // of its journal, such as "3"
    readonly library: ChangeId               // the first change of its history
    readonly head: ChangeId
    readonly received: ChangeId | null       // what it has of the machine that asks
    readonly machine: MachineIdentity
    readonly journal: string                 // the folder, for git
    readonly inbox: string                   // the ref to push to, made for the machine that asks
    readonly freeBytes: number
    readonly sharesBlocks: boolean
}
/** One known machine, as `peers.json` keeps it. */
export interface Peer extends PeerAddress {
    readonly machine: MachineIdentity
    readonly lastSync: string | null         // ISO date of the last sync that reached it and came to its end
    readonly delivered: ChangeId | null      // the head of ours that it last accepted
    readonly applied: boolean                // whether its own head contained that when last asked
    readonly problem: string | null          // why the last attempt failed
}
/** A machine that was connected just now. */
export interface Connected extends Peer {
    readonly note: string | null             // which machine it took the place of, and whether an archive was lost with that
}
export interface MachineOutcome {
    readonly name: string; readonly address: string
    readonly reached: boolean
    readonly problem: string | null          // the first thing asked of this machine that was not done, whatever the cause
    readonly audioFetched: number
    readonly audioSent: number               // confirmed by it as held
    readonly audioUnconfirmed: number        // sent or tried, but not confirmed; any makes a problem
    readonly received: boolean               // its changes are in our library
    readonly delivered: boolean              // it has accepted ours
    readonly applied: boolean                // its library contains ours
    readonly note: string | null             // what the owner should know of it though nothing went wrong
}
export interface SyncOptions {
    /** Names, addresses or IDs of the machines to sync with; all that are known if this is absent or empty. */
    readonly machines?: readonly string[]
    /** Also fetches the audio that only replaced versions and deleted samples need, of what belongs here. An archive always fetches all of it. */
    readonly allVersions?: boolean
    /** Called after each batch of audio. */
    readonly onProgress?: (step: SyncProgress) => void
}
export interface NotRemoved {
    readonly path: LibraryPath
    readonly reason: string
}
/** Some stored audio: how many contents, and their size. */
export interface AudioAmount {
    readonly files: number
    readonly bytes: number
}
export interface SyncReport {
    readonly head: ChangeId
    readonly affected: number                // samples that belong here and are shown differently since, or that begin or cease to belong here
    readonly machines: readonly MachineOutcome[]
    /**
     * After the sync there is no sound copy of the audio here, and no machine that was reached could give one whole. If one could not be
     * asked about it, that is told as its problem instead. Audio that came damaged can be sound on the machine that it came from, as it can
     * have been damaged on the way: that is told as that machine's problem too, and the next sync fetches it anew. Only samples that
     * belong here.
     */
    readonly missing: readonly LibraryPath[]
    /**
     * The same for contents that no sample shows now. Unless every version was asked for, only damaged ones, and those that machines
     * gave to a sample without knowing of one another. Only of what belongs here.
     */
    readonly missingOldVersions: readonly ContentHash[]
    readonly kept: readonly LibraryPath[]
    /** What to know of the list of damaged audio here, if it could not be read or written. Everything else is done all the same. */
    readonly damagedList: string | null
    /** What was not sent as it is not recorded. */
    readonly unrecorded: Unrecorded
    /**
     * Which folders this machine holds now, by the names that they have, if that is not settled: choices that it made without knowing of
     * each other stand side by side, such as from before and after it was put back from a backup, and what any of them keeps is kept.
     * Empty if that is everything. The next `hold` or `release` here settles it. Null if all is settled, and on an archive.
     */
    readonly unsettledRules: Rules | null
    /** Audio that this sync has let go of, as this machine does not hold it and an archive has it. */
    readonly released: AudioAmount
    /** Audio that this machine does not hold, and that stays until an archive confirms in a sync that it has it. That is no trouble. */
    readonly stillLeaving: AudioAmount
    /**
     * The samples that such audio is of, by their present or last path, if an archive was asked for it in this sync and none has confirmed
     * it. Why is not known: an archive also gives no reason. Empty if no archive could be asked.
     */
    readonly notConfirmed: readonly LibraryPath[]
    /** The samples whose audio stays because of trouble with the store of this machine, by the same paths, and what that is. */
    readonly notRemoved: readonly NotRemoved[]
}
/** Files in the sample folder that are not recorded as they are. */
export interface Unrecorded {
    readonly files: readonly LibraryPath[]        // new ones, and those that are edited or may be
    readonly unreadable: readonly LibraryPath[]   // files and folders of which nobody can tell
    readonly unsupported: readonly string[]       // what cannot be recorded, such as links and folders with unusable names
    readonly problem: string | null               // why the folder could not be looked at; then the lists are empty
}
/** How far the audio is that moves between this machine and another. */
export interface SyncProgress {
    readonly machine: string; readonly direction: 'fetching' | 'sending'
    readonly files: number; readonly ofFiles: number
    readonly bytes: number; readonly ofBytes: number
}
/** What `status` adds. */
export interface Sharing {
    readonly unsent: number                  // changes that no other machine has accepted
    /**
     * Samples with any version that no archive said it has, by their present or last path. Null if no archive is known. An archive goes by the
     * names and sizes of its stored files for that, and reads none.
     */
    readonly notArchived: readonly LibraryPath[] | null
    /**
     * Those of `notArchived` of which a sync here can bring such a version to an archive: its audio is here, or is fetched as it belongs here.
     * The audio of the others is on other machines alone, if on any. On an archive they are all of them.
     */
    readonly canBeSent: readonly LibraryPath[]
    readonly missing: readonly LibraryPath[]
    readonly unmerged: readonly string[]     // names of machines whose changes were delivered here, not merged
    readonly machines: readonly Peer[]
    /** What to know of the list of damaged audio here, if it cannot be read. */
    readonly damagedList: string | null
    /** The same for the lists of what archives have confirmed. What was on one that cannot be read is in `notArchived`. */
    readonly archivedLists: readonly string[]
    /** Stored audio that this machine does not hold. It goes with the next sync in which an archive confirms that it has it. */
    readonly stillLeaving: AudioAmount
}
