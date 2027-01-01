import {FolderMove} from "@/manager/holding/follow"

export type SampleId = string        // lower-case UUID
export type ContentHash = string     // 64 lower-case hex digits
export type ChangeId = string        // git commit hash
export type LibraryPath = string     // relative, "/"-separated, NFC

export interface Content { readonly hash: ContentHash; readonly size: number }
export interface SampleRecord {
  readonly id: SampleId; readonly path: LibraryPath
  readonly content: Content; readonly deleted: boolean
}
export type ChangeKind = 'init' | 'add' | 'edit' | 'move' | 'delete' | 'undo' | 'redo' | 'merge' | 'resolve' | 'hold' | 'release'
/** Something that machines changed without knowing of one another. `path` is where the sample is shown now. */
export type Conflict =
  | { readonly kind: 'edited-twice'; readonly path: LibraryPath; readonly copies: readonly LibraryPath[] }
  | { readonly kind: 'moved-twice'; readonly path: LibraryPath; readonly others: readonly LibraryPath[] }
  /** `holder` is the sample that has the name or, if a folder has it, the first sample in that folder. */
  | { readonly kind: 'name-taken'; readonly path: LibraryPath; readonly wanted: LibraryPath; readonly holder: LibraryPath }
  | { readonly kind: 'same-sample'; readonly path: LibraryPath }
  | { readonly kind: 'edited-and-deleted'; readonly path: LibraryPath }

export interface ChangeMeta {
  readonly version: 1; readonly kind: ChangeKind; readonly machine: string
  readonly summary: string; readonly target?: ChangeId; readonly path?: LibraryPath
  readonly from?: string                       // the ID of the machine whose changes a merge took in: always there for one
  readonly settled?: readonly Conflict[]       // what a resolve ended: always there for one, and never empty
  readonly moved?: FolderMove                  // what a move moved: always there for one
}
export interface Change extends ChangeMeta {
  readonly id: ChangeId; readonly at: Date
  readonly machineName: string                 // as it was called then; `machine` is its ID
  readonly fromName?: string                   // what the machine in `from` was called last, if a change of its own tells
  readonly parents: readonly ChangeId[]        // two for a merge, this machine's own first; none for the first change
}
/** A sample added or altered. */
export interface SampleDelta { readonly before: SampleRecord | null; readonly after: SampleRecord }
/** A conflict copy whose record a merge removed. */
export interface DroppedCopy { readonly before: SampleRecord; readonly after: null }
/** What a change did to one sample, compared with its first parent. */
export type RecordDelta = SampleDelta | DroppedCopy

/** What the owner says of files of an older copy whose content the library has elsewhere, or had once. */
export type ImportChoice = 'moved' | 'copies' | 'leave'
/** `folder` is in the older copy, and '' is all of it. 'moved' may stand with one of the others, which then holds for the rest. */
export interface FolderChoice { readonly folder: LibraryPath; readonly choice: ImportChoice }

export type Operation =
  | { kind: 'add'; sources: readonly string[]; into: LibraryPath }   // into '' means the top level
  | { kind: 'move'; from: LibraryPath; to: LibraryPath }
  | { kind: 'delete'; path: LibraryPath }
  | { kind: 'record'; paths?: readonly LibraryPath[] }
  | { kind: 'undo'; change: ChangeId; path?: LibraryPath }
  | { kind: 'redo'; change: ChangeId; path?: LibraryPath }
  | { kind: 'resolve'; path: LibraryPath }     // accepts what is shown there; '' means the whole library
  | { kind: 'import'; source: string; choices: readonly FolderChoice[] }
  /** Which folders this machine holds, '' being the whole library. With `only` it holds no others. */
  | { kind: 'hold'; folders: readonly LibraryPath[]; only: boolean }
  | { kind: 'release'; folders: readonly LibraryPath[] }

/**
 * 'sample-there' is for a new file of the owner's where the library has a sample already, and 'sample-not-held' for one where that
 * sample does not belong on this machine, so that nothing waits for the place.
 */
export type SkipReason = 'changed-since' | 'path-taken' | 'sample-there' | 'sample-not-held' | 'still-changing' | 'unreadable'
export interface Skip { readonly path: LibraryPath; readonly reason: SkipReason }
/** How a file looked when it was planned; if it looks different when the plan is applied, it is refused. */
export interface Seen { readonly size: number; readonly mtimeMs: number }
export interface Ingest {
  readonly source: string; readonly record: Omit<SampleRecord, 'content'>
  readonly seen: Seen
}
/** A file of an older copy as it was read. */
export interface SourceFile { readonly path: LibraryPath; readonly content: Content; readonly seen: Seen }
export interface ElsewhereFile {
  readonly path: LibraryPath
  /** Where the library has that content; empty if it deleted or replaced it. */
  readonly at: readonly LibraryPath[]
  /**
   * Why the file is no move: each sample with its content has a file already, or something that stays is at its path. Null if
   * it is one, or would be if every folder without a choice were given as moved, and where moved was not asked for.
   */
  readonly noMove: 'no-sample-left' | 'place-taken' | null
}
/** Files directly in one folder of an older copy that came to the same choice, so that a folder can be there more than once. */
export interface ElsewhereGroup {
  readonly folder: LibraryPath
  /** Null if it has still to be made. */
  readonly choice: ImportChoice | null
  readonly files: readonly ElsewhereFile[]
}
/** What was skipped, as other programs left it. */
export interface SkippedMetadata {
  /** How many files, without `.DS_Store`. */
  readonly metadataFiles: number
  /**
   * Paths of skipped folders that could not be read. Nobody knows how many files are in them, or whether there are samples among those, so
   * none of them is counted, and whoever is told the number is to be told of these too.
   */
  readonly unreadableMetadataFolders: readonly string[]
}
/** How an older copy of the samples stands to the library. What was skipped was not read or taken in, and does not count for `allHeld`. */
export interface Comparison extends SkippedMetadata {
  /** How many files were read. */
  readonly files: number
  /** How many have the content that the library has at their path, or that an earlier import put beside it. */
  readonly same: number
  /** An earlier version of the sample at that path: nothing to do. */
  readonly older: readonly LibraryPath[]
  /** Content that the library never had. */
  readonly added: readonly LibraryPath[]
  readonly besides: readonly {readonly path: LibraryPath; readonly as: LibraryPath}[]
  readonly elsewhere: readonly ElsewhereGroup[]
  /** Links, special and unreadable files, and those that the library can have no place for. */
  readonly unusable: readonly string[]
  /**
   * Files and folders that came, went or changed from the first look at the older copy to the last, which comes after everything
   * was read. What was found out about them may not hold any more.
   */
  readonly changed: readonly string[]
  /** Known to the library or not, this machine's store has no sound copy of these now. An import stores them. */
  readonly notHeld: readonly LibraryPath[]
  /**
   * There are files, every one was read, none is unusable, nothing changed meanwhile, the library's history knows the content of
   * each, and this machine's store has a copy of each whose hash was checked just now.
   */
  readonly allHeld: boolean
  /** Files whose content no archive has confirmed, as of the last sync. Null if no archive is known. */
  readonly notArchived: number | null
  /** Whether this machine is an archive itself. */
  readonly isArchive: boolean
  /** As `notArchived`, but of archives other than this machine: only those have a second copy. Null if none is known. */
  readonly notInOtherArchives: number | null
  /** Lists of what an archive has confirmed that could not be read, and what to do. What was on them counts as not confirmed. */
  readonly archivedLists: readonly string[]
}
/** What an import is doing: it has listed a folder of the older copy ('' is its top), or read one more file. */
export type ImportProgress =
  | { readonly kind: 'listed'; readonly folder: string }
  | { readonly kind: 'read'; readonly what: 'older copy' | 'stored audio'; readonly files: number; readonly ofFiles: number }
export type OnImportProgress = (step: ImportProgress) => void
/** An add, a record or an import tells what it skipped; for a record with paths, only what is under those. */
export interface Plan extends SkippedMetadata {
  readonly operation: Operation; readonly expectedHead: ChangeId; readonly meta: ChangeMeta
  readonly deltas: readonly SampleDelta[]      // changes whose content is already stored
  readonly ingests: readonly Ingest[]          // content to store when applied
  readonly skipped: readonly Skip[]
  /** Every conflict that a resolve ends, also outside its path. Empty for other operations. */
  readonly settles: readonly Conflict[]
  /**
   * Edited files that a record takes in, but that only their place connects with a sample, since the folder's state was
   * lost: each can be something else than an edit of the sample at its path. Empty for other operations.
   */
  readonly uncertain: readonly LibraryPath[]
  /** Null for all but an import. */
  readonly comparison: Comparison | null
  /** Every file that an import has read. Empty for other operations. */
  readonly sources: readonly SourceFile[]
  /**
   * How many files would leave the sample folder of this machine, as their samples are deleted or do not belong here any more, and how
   * many samples begin to belong here. A sample that is added and not counted as arriving does not belong here.
   */
  readonly here: { readonly leaving: number; readonly arriving: number }
  /**
   * Samples that will belong here and whose audio an archive has, but not this machine: their files come with the next `sync`. Also those that
   * were waiting for theirs before. Sorted. The result of `apply` can have fewer: what a file brings in is only known once it is stored, and
   * an `add` or a `record` can bring just the audio that a sample waits for.
   */
  readonly toFetch: readonly LibraryPath[]
  /** If more than 100 samples are affected, more than one conflict is settled, or anything is uncertain. */
  readonly needsConfirmation: boolean
}
