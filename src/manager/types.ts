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
export interface ChangeMeta {
  readonly version: 1; readonly kind: ChangeKind; readonly machine: string
  readonly summary: string; readonly target?: ChangeId; readonly path?: LibraryPath
}
export interface Change extends ChangeMeta {
  readonly id: ChangeId; readonly at: Date
  readonly machineName: string                 // as it was called then; `machine` is its ID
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

export interface Skip { readonly path: LibraryPath; readonly reason: 'changed-since' | 'path-taken' | 'still-changing' }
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
  readonly needsConfirmation: boolean          // more than 100 samples affected
}
