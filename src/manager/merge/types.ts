import {Rules} from "@/manager/holding/rules"
import {ChangeId, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

export type Field = 'path' | 'content' | 'state'
export type SampleState = 'live' | 'deleted'

/** `change` is null when it is the field's only write: git's history tells which change that was. */
export interface Write<T> { readonly value: T; readonly change: ChangeId | null }

export interface SampleWrites {
  readonly path: readonly Write<LibraryPath>[]
  readonly content: readonly Write<Content>[]
  readonly state: readonly Write<SampleState>[]
}

/** Kept only where the record alone does not tell a sample's writes. */
export interface ConflictEntry {
  readonly id: SampleId
  readonly copyOf?: SampleId                       // a copy that exists only while the conflict does
  readonly sameAs?: SampleId                       // shown as deleted because this one has its place and content
  readonly path?: readonly Write<LibraryPath>[]
  readonly content?: readonly Write<Content>[]
  readonly state?: readonly Write<SampleState>[]
}

/** A change that wrote the rules of a machine, and what it left; null if the machine holds everything since. */
export interface RulesWrite { readonly change: ChangeId; readonly rules: Rules | null }

/** The samples as a machine shows them. */
export interface ShownSamples {
  readonly records: ReadonlyMap<SampleId, SampleRecord>
  readonly conflicts: ReadonlyMap<SampleId, ConflictEntry>
}

/** Everything that the journal tells at one change. */
export interface Shown extends ShownSamples {
  /** The rules of each machine by its ID. One that is not there holds everything. */
  readonly holdings: ReadonlyMap<string, Rules>
}

/** What a change alters in the journal; null removes an entry. */
export interface ShownDelta {
  readonly records: readonly SampleRecord[]
  readonly conflicts: ReadonlyMap<SampleId, ConflictEntry | null>
  /** Copies that a merge no longer shows, because a later edit replaced their content. Their records are removed. */
  readonly dropped?: readonly SampleId[]
  /** The rules that this change writes, by machine; null removes the file. */
  readonly holdings?: ReadonlyMap<string, Rules | null>
}
