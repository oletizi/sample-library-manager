export type SampleId = string        // lower-case UUID
export type ContentHash = string     // 64 lower-case hex digits
export type ChangeId = string        // git commit hash
export type LibraryPath = string     // relative, "/"-separated, NFC

export interface Content { readonly hash: ContentHash; readonly size: number }
export interface SampleRecord {
  readonly id: SampleId; readonly path: LibraryPath
  readonly content: Content; readonly deleted: boolean
}
export type ChangeKind = 'init' | 'add' | 'edit' | 'move' | 'delete' | 'undo' | 'redo' | 'merge' | 'resolve'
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

export type Operation =
  | { kind: 'add'; sources: readonly string[]; into: LibraryPath }   // into '' means the top level
  | { kind: 'move'; from: LibraryPath; to: LibraryPath }
  | { kind: 'delete'; path: LibraryPath }
  | { kind: 'record'; paths?: readonly LibraryPath[] }
  | { kind: 'undo'; change: ChangeId; path?: LibraryPath }
  | { kind: 'redo'; change: ChangeId; path?: LibraryPath }
  | { kind: 'resolve'; path: LibraryPath }     // accepts what is shown there; '' means the whole library

/** 'sample-there' is for a new file of the owner's where the library has a sample already. */
export type SkipReason = 'changed-since' | 'path-taken' | 'sample-there' | 'still-changing' | 'unreadable'
export interface Skip { readonly path: LibraryPath; readonly reason: SkipReason }
/** How a file looked when it was planned; if it looks different when the plan is applied, it is refused. */
export interface Seen { readonly size: number; readonly mtimeMs: number }
export interface Ingest {
  readonly source: string; readonly record: Omit<SampleRecord, 'content'>
  readonly seen: Seen
}
export interface Plan {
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
  /** If more than 100 samples are affected, more than one conflict is settled, or anything is uncertain. */
  readonly needsConfirmation: boolean
}
