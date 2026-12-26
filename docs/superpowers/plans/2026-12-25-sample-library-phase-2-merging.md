# Sample Library Phase 2, Part 1: Merging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two libraries that share a history and have each changed can be merged, in any order and any number of times, into the same library, with every conflict shown and nothing lost.

**Architecture:** The records in the journal stay what they are: the library as the owner sees it. Beside them, `conflicts/` keeps the competing writes of samples that have any. The library shown is a pure function of the writes that no later change has replaced, and git's history says which those are. So machines with the same changes show the same library, whatever order they merged in.

**Tech Stack:** As phase 1: TypeScript 4.9, Node 22, git 2.38 or later, Jest with ts-jest, yargs 17, tsx.

**Spec:** `docs/superpowers/specs/2026-12-24-distributed-sample-sync-design.md`, sections "The journal", "Conflicts" and "Tests that must pass".

**Reference model:** `docs/superpowers/plans/2026-12-25-merge-model.mjs`, a throwaway simulation of the rules below. Run it with `node <file> <first seed> <count>`. `2026-12-25-merge-model-git.mjs` beside it puts the same histories into real git repositories and works out each merge again from what Task 5 reads.

## Phase 2 is four plans

Phase 2 holds several subsystems that can each be built and tested alone. This is the first. The others are written when the one before is done, because each depends on what that shows.

| Part | Delivers | Depends on |
|---|---|---|
| **1. Merging** (this plan) | Conflicts, `resolve`, merging two histories on one machine | Phase 1 |
| **2. Sync and join** | `join`, `sync` over SSH, "delivered" and "applied", "archived" and "missing", restoring the full machine from an older backup. Every machine holds everything | 1 |
| **3. Holding part of the library** | `hold`, `release`, "not held" | 2 |
| **4. Linked folders** | Read-only hard links and `edit`, for disks that cannot share blocks | 2 |

Carried into later parts:

- Part 2: rsync must leave out `*.damaged-*` files in the store. A folder that cannot be read must not stop a sync without saying which one it is.
- Part 3: each machine's choice of folders is to go in the journal, but format 2 has no room for `machines/<machine id>`: receiving refuses a change with any file outside `records/` and `conflicts/`. It needs a new format or a change to this one, which is decided in part 2, before a real library is made.
- Part 4: needed only if a machine's disk cannot share blocks. Look at the real disks before planning it.

No real library is converted until all the parts that the owner's machines need pass on copies.

## Global Constraints

- All of phase 1's global constraints hold: `@/` imports; interfaces first; composition; no `any`, `as Type` or `@ts-ignore`; files under 500 lines; no fallbacks; no mock data outside tests; no hooks; no database; tests use only temporary folders; commit messages carry no AI attribution.
- Winners, and the names and IDs of conflict copies, come only from the conflicting records, never from clocks, chance or the order of merging.
- History is never rewritten, and nothing is force-pushed.
- An ordinary change alters only what the owner asked for. Nothing else in the shown library may move, appear or disappear because of it.
- `sync` and `join` are not built here. No network and no SSH.
- Journals of format 1 are refused with a message. There is no conversion, since no real library exists yet.

## Review Focus

- The owner moves a folder that holds a conflicted sample and its copy: both move, and the copy does not jump back or vanish. (Task 3)
- The owner deletes one of two samples that wanted the same name: the other keeps the name it is shown under, and does not silently take the freed name. (Task 3)
- One machine deletes a folder while another edits one sample in it: that sample stays, and is listed; the rest is deleted. (Task 4)
- The program is killed between recording a merge and updating the folder, with an unrecorded edit in the folder: the next command finishes, and the edit is kept. (Task 6)
- A sample name so long that adding "(conflict …)" passes 255 bytes: the name is shortened, not refused, and is the same on every machine. (Task 2)

## The rules

**Writes.** A sample has three fields: `path`, `content` and `state` (live or deleted). An ordinary change *writes* a field when it alters it, or when it ends a conflict about it. Changing the content of a live sample also writes `state`, so an edit outlives a delete made elsewhere. A merge writes nothing.

**What a sample is.** For each field, the set of writes that no later change has replaced. Usually that is one.

**What is shown**, in this order:

1. A sample is live if any of its `state` writes is live.
2. Its path is the smallest of its paths, and its content the one with the smallest hash.
3. Every other content is a copy beside it: ID derived from the sample's ID and the hash, name `kick (conflict 1a2b3c4d).wav` with the first 8 digits of the hash. If a real sample already has that ID and is live with that content, it is that copy. If a real sample has the ID but not so, derive again from the derived ID.
4. If several want one path (compared by `pathKey`), real samples come before copies, then the lowest ID keeps the name. One with the same content as the keeper is shown as deleted, with a pointer to the keeper. Any other is renamed with the first 8 digits of its own ID.
5. A file whose path others need as a folder is renamed the same way.
6. If such a name is wanted or used already, or needed as a folder (all compared by `pathKey`), the full ID is used, then the full ID with `-1`, `-2` and so on.

**Merging a field.** If one side has not written it since the histories parted, take the other side's set. Otherwise keep each write that both have, or that the other side's history does not contain.

**Which change made a write.** Merges write nothing, so every write was made by an ordinary change, which has one parent. A field with several writes has their change IDs in the entry. A lone write has none, and needs none:

- If its side has not written the field since the histories parted, the other side's set is taken whole.
- If it has, the lone write is the newest change on that side that wrote the field. A lone write has replaced every other write of the field in its history, so all of those are its ancestors, and `--topo-order` lists it before them.

Where a field has several writes there is no single newest one, and `newest` is not used for it, except to tell that the side has written the field.

**An ordinary change** is given as the records the owner is to see. Write what differs. Then work out what is shown; wherever that differs from what the owner was shown before, write the value they were shown; repeat until nothing differs. Every round writes a field that no earlier round wrote, so this ends. A field that ends as it began counts as not written.

## File Structure

| File | Responsibility |
|---|---|
| `src/manager/journal/` | `git-journal.ts` split by concern: `git.ts` (running git, batches), `change-meta.ts`, `journal-reader.ts`, `git-journal.ts` |
| `src/manager/conflict-record.ts` | Text form of a conflict entry |
| `src/manager/merge/writes.ts` | From records and entries to sets of writes, and which fields a change wrote |
| `src/manager/merge/show.ts` | From sets of writes to records and entries |
| `src/manager/merge/conflict-names.ts` | Derived IDs and names |
| `src/manager/merge/settle.ts` | Ordinary changes in a library that has conflicts |
| `src/manager/merge/merge.ts` | Merging two sides |
| `src/manager/merge/history-merger.ts` | The same on a journal |
| `src/manager/conflicts.ts` | Conflicts as the owner is told of them |

### Shared types (`src/manager/merge/types.ts`, created in Task 1)

```ts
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
export interface Shown {
  readonly records: ReadonlyMap<SampleId, SampleRecord>
  readonly conflicts: ReadonlyMap<SampleId, ConflictEntry>
}
/** What a change alters in the journal; null removes an entry. */
export interface ShownDelta {
  readonly records: readonly SampleRecord[]
  readonly conflicts: ReadonlyMap<SampleId, ConflictEntry | null>
  /** Copies that a merge no longer shows, because a later edit replaced their content. Their records are removed. */
  readonly dropped?: readonly SampleId[]
}
```

---

### Task 1: Journal format 2

**Files:**
- Create: `src/manager/merge/types.ts`, `src/manager/conflict-record.ts`, `src/manager/journal/{git,change-meta,journal-reader,git-journal}.ts`
- Remove: `src/manager/git-journal.ts` (moved)
- Modify: `src/manager/import-stream.ts`, `src/manager/types.ts`, importers of the journal
- Test: `test/unit/manager/conflict-record.test.ts`, `test/integration/manager/git-journal.test.ts`

**Interfaces:**
- Consumes: `CommandRunner`, `journalFile`, `parseRecord`, `serializeRecord`.
- Produces:
  - `serializeConflict(entry: ConflictEntry): string`, `parseConflict(id: SampleId, text: string): ConflictEntry`, `conflictFile(id: SampleId): string` (`conflicts/aa/bb/<id>`)
  - `ChangeKind` gains `'merge' | 'resolve'`; `Change` gains `readonly parents: readonly ChangeId[]`
  - `Journal.conflicts(at?: ChangeId): Promise<ReadonlyMap<SampleId, ConflictEntry>>`
  - `Journal.commit(expectedHead: ChangeId, meta: ChangeMeta, changed: ShownDelta, mergedWith?: ChangeId): Promise<ChangeId>`; with `mergedWith` the commit has two parents, `expectedHead` first. `dropped` is allowed only in a merge
  - `Journal.deltas(change)` compares with the first parent. `RecordDelta.after` becomes `SampleRecord | null`; null, which only a merge can give, is a dropped copy

- [ ] **Step 1: Move `git-journal.ts` into `src/manager/journal/` as the four files above, with no change in behaviour.** Run `npm test`. Expected: all pass. Commit `refactor: split the journal by concern`.

- [ ] **Step 2: Write the failing tests for the text form**

```ts
const TEXT = 'sample-conflict 1\n'
  + `path ${C1} Drums/kick.wav\npath ${C2} Kicks/kick.wav\n`
  + `content ${C1} ${H1} 10\ncontent ${C3} ${H2} 12\n`
it('has one exact text form', () => {
  const entry = parseConflict(ID, TEXT)
  expect(serializeConflict(entry)).toBe(TEXT)
  expect(entry.path?.map(w => w.value)).toEqual(['Drums/kick.wav', 'Kicks/kick.wav'])
})
it('writes a lone write with - for its change', () => {
  expect(serializeConflict({id: ID, path: [{value: 'a.wav', change: null}]})).toBe('sample-conflict 1\npath - a.wav\n')
})
it.each([
  ['writes out of order', TEXT_WITH_C2_FIRST], ['the same change twice', TEXT_WITH_C1_TWICE],
  ['- among several', TEXT_WITH_DASH_AMONG_TWO], ['a path that is not a library path', 'sample-conflict 1\npath - ../a\n'],
  ['no lines', 'sample-conflict 1\n'], ['another version', 'sample-conflict 2\npath - a.wav\n'],
])('refuses %s', (_, text) => expect(() => parseConflict(ID, text)).toThrow(expect.objectContaining({code: 'BAD_RECORD'})))
```

Order of lines: `copy-of`, `same-as`, then `path`, `content`, `state`; within a field by change ID.

- [ ] **Step 3: Run them.** `npx jest conflict-record`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement `conflict-record.ts`.** Expected: PASS.
- [ ] **Step 5: Write the failing journal tests**

```ts
it('keeps conflict entries beside the records, and removes them', async () => {
  const one = await journal.commit(head, META, {records: [A], conflicts: new Map([[A.id, ENTRY]])})
  expect(await journal.conflicts()).toEqual(new Map([[A.id, ENTRY]]))
  await journal.commit(one, META, {records: [], conflicts: new Map([[A.id, null]])})
  expect((await journal.conflicts()).size).toBe(0)
  expect(await journal.conflicts(one)).toEqual(new Map([[A.id, ENTRY]]))
})
it('records a merge with both parents, ours first', async () => {
  const merge = await journal.commit(ours, {...META, kind: 'merge'}, {records: [B], conflicts: new Map()}, theirs)
  const [newest] = await journal.changes()
  expect(newest).toMatchObject({id: merge, kind: 'merge', parents: [ours, theirs]})
  expect((await journal.deltas(merge)).map(d => d.after)).toEqual([B])   // against ours
})
it('removes the record of a copy that a merge drops, and gives it as a delta with no after')
it('refuses to drop a record in an ordinary change')               // BAD_RECORD, nothing committed
it('refuses a journal of format 1, says why, and alters no file in it or in the sample folder', async () => {
  await expect(openJournal(runner, formatOneJournal, MACHINE, now)).rejects.toMatchObject({
    code: 'BAD_RECORD', message: expect.stringContaining('made by an earlier version')})
})
```

- [ ] **Step 6: Run them, then implement.** Format file `2\n`. `fast-import` takes `merge <commit>` after `from`, and `D <file>` to remove. `problems()` also reads every conflict entry. Expected: `npx jest git-journal` PASS.
- [ ] **Step 7: Run `npm run typecheck` and the whole suite; commit** `feat: journal format 2, with conflict entries and merges`.

---

### Task 2: What is shown

**Files:**
- Create: `src/manager/merge/{writes,show,conflict-names}.ts`
- Test: `test/unit/manager/merge/show.test.ts`

**Interfaces:**
- Consumes: Task 1's types; `pathKey`, `ancestors` from `paths.ts`.
- Produces:
  - `readWrites(shown: Shown): Map<SampleId, SampleWrites>`; copies that exist only in the conflict are left out
  - `show(samples: ReadonlyMap<SampleId, SampleWrites>): Shown`
  - `copyId(source: SampleId, hash: ContentHash): SampleId`: the first 32 hex digits of SHA-256 over `<source>\n<hash>`, laid out as a UUID
  - `conflictName(path: LibraryPath, tag: string): LibraryPath`: before the last extension; the stem is shortened by whole characters until the name is at most 255 bytes in NFD UTF-8; the tag is never shortened. An extension of more than 16 bytes counts as part of the stem, so there is always room

An entry is written for a sample exactly when a field has more than one write, or its only write is not what the record shows, or it is a copy, or it has `sameAs`. Only those fields are listed.

- [ ] **Step 1: Write the failing tests**, one for each rule of "What is shown":

```ts
it('shows a sample edited twice as itself and one copy beside it', () => {
  const {records, conflicts} = show(new Map([[S, sample({path: 'k.wav', content: [[C1, HIGH], [C2, LOW]]})]]))
  expect(records.get(S)).toMatchObject({path: 'k.wav', content: LOW})
  expect(records.get(copyId(S, HIGH.hash))).toMatchObject({path: `k (conflict ${HIGH.hash.slice(0, 8)}).wav`, content: HIGH})
  expect(conflicts.get(copyId(S, HIGH.hash))).toEqual({id: copyId(S, HIGH.hash), copyOf: S})
})
it('keeps an edited sample that was deleted elsewhere')            // state [deleted, live] is shown live
it('shows one of two destinations and keeps the other in the entry')
it('gives a contested name to the lowest ID and renames the other') // also for kick.wav and KICK.wav
it('shows two identical samples at one path as one, with a pointer')
it('renames a file where others need a folder, never the folder')
it('uses the full ID when the short name is taken')
it('does not make a copy that is already a real, live sample')
it('derives another ID when the real sample of that ID was deleted or edited')
it('shortens a 255-byte name, by whole characters, to one that fits')  // also with no extension, and with one of 250 bytes
it('takes a name that differs from a wanted one only in case or accents as taken') // short, full-ID and numbered names
it('drops a copy when a later edit has replaced its content')
it('gives equal results for any order of the map and of the writes')
it('reads back exactly the writes it was given: readWrites(show(x)) equals x', () => { /* 2,000 random libraries */ })
```

In the last, single writes compare by value and the rest by value and change.

- [ ] **Step 2: Run them.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Follow `view` and `stored` in the reference model, with real IDs, `pathKey`, and names by the rules above. One pass over the live samples; no step may be quadratic.
- [ ] **Step 4: Run them.** Expected: PASS. Commit `feat: work out what a library with conflicts shows`.

---

### Task 3: Ordinary changes in a library with conflicts

**Files:**
- Create: `src/manager/merge/settle.ts`; extend `writes.ts`
- Test: `test/unit/manager/merge/settle.test.ts`

**Interfaces:**
- Consumes: `readWrites`, `show`.
- Produces:
  - `settleChange(before: Shown, wanted: readonly SampleRecord[]): ShownDelta`: `wanted` are the records after the change; the result includes them
  - `settleAsShown(before: Shown, ids: ReadonlySet<SampleId>): ShownDelta`: ends the conflicts of these samples, of their copies and sources, and of those they share a contested name with, as they are shown
  - `writtenFields(before: Shown, after: Shown, id: SampleId): ReadonlySet<Field>`

- [ ] **Step 1: Write the failing tests**

```ts
it('moves a conflicted sample and its copy together')            // both under the new folder; afterwards both are real
it('makes the copy a sample of its own when the original is edited')
it('makes the copy a sample of its own when the copy is moved, edited or deleted')
it('leaves a renamed sample its name when the holder of the contested name is deleted')
it('leaves an identical sample deleted when the one shown for it is edited, moved or deleted')
it('does not touch conflicts elsewhere in the library')          // the delta holds no other ID
it('settles 200 samples that wanted one name when its holder is deleted')
it('returns the wanted records unchanged, and no entries, when there are no conflicts')
it('settleAsShown changes no shown record and leaves none of these conflicts')
it('reads back what was written: writtenFields equals the fields the change meant to write') // random, 2,000 runs
```

Every test also asserts the main property with a shared helper: after the change, the shown records equal the earlier ones with `wanted` put in, and every field that `writtenFields` does not name keeps exactly its earlier writes.

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** after `change` and `detect` in the reference model, including the rule that a field that ends as it began was not written. With no conflicts before the change, return at once without working out the whole library. Do not limit the number of rounds: many samples can want one name, and each round frees one. If a round writes no field that an earlier one had not, throw `BAD_RECORD` naming a sample that still differs.
- [ ] **Step 4: Run them.** Expected: PASS. Commit `feat: settle the conflicts that a change touches`.

---

### Task 4: Merging

**Files:**
- Create: `src/manager/merge/merge.ts`
- Test: `test/unit/manager/merge/merge.test.ts`, `test/unit/manager/merge/merge-random.test.ts`

**Interfaces:**
- Consumes: `readWrites`, `show`, `settleChange`, `writtenFields`.
- Produces:

```ts
/** One side of a merge, since the two histories parted. */
export interface Side {
  readonly shown: Shown
  /** The changes that only this side has. */
  readonly own: ReadonlySet<ChangeId>
  /** For each sample and field written by those, the newest such change. */
  readonly newest: ReadonlyMap<SampleId, ReadonlyMap<Field, ChangeId>>
}
export function mergeSides(ours: Side, theirs: Side): Shown
```

A lone write has no change ID in its entry. If its side has written the field since the parting, the change is `newest`; if not, the whole set comes from the other side, so no ID is needed.

- [ ] **Step 1: Write the failing tests**, one for each row of the spec's conflict table, each merged both ways round with equal results, and:

```ts
it('merges a rename on one side with an edit on the other, without a conflict')
it('deletes a folder but keeps the one sample that was edited elsewhere')
it('does not bring back a settled conflict when a machine that never saw it settled merges')
it('makes one copy, not two, when two machines settle the same conflict')
it('gives the same result when merged again')
it('keeps a settled conflict settled when another machine writes the content it was settled to')
it('does not bring back the version not chosen (rm and mv) when machines from before the choice merge')
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement `mergeSides`.** Expected: PASS.
- [ ] **Step 4: Port the reference model's `run` and `check` to `merge-random.test.ts`** against the real functions, with 3 to 5 machines. For every seed: each result equals the one worked out from the whole history; all merge orders agree; no two live samples share a place; every content of a live sample is shown. 400 seeds in the suite; `MERGE_SEEDS=first:count` runs others. Include seeds in which machines stay away for most of the run, and use names that differ only in case or accents.
- [ ] **Step 5: Show that the test can fail.** Break each of the two halves of the merge rule and the "same content" rule in turn, confirm failures, restore, and say so in the report. Then run at least 20,000 seeds in parallel parts.
- [ ] **Step 6: Commit** `feat: merge two histories into one library`.

---

### Task 5: Merging journals

**Files:**
- Create: `src/manager/merge/history-merger.ts`; extend `src/manager/journal/journal-reader.ts`
- Test: `test/integration/manager/history-merger.test.ts`

**Interfaces:**
- Consumes: `mergeSides`, `Journal`.
- Produces:
  - `Journal.receive(from: string, machine: string): Promise<ChangeId>`: fetches the head of the journal in folder `from` to `refs/machines/<machine>` and returns it. A ref never moves to a change that does not contain the one it was at: `BAD_RECORD`
  - `Journal.side(head: ChangeId, other: ChangeId): Promise<Side>`
  - `Journal.moveTo(expectedHead: ChangeId, head: ChangeId): Promise<void>`: only forward
  - `mergeHistory(journal: Journal, other: ChangeId, meta: ChangeMeta): Promise<{head: ChangeId; result: 'nothing-new' | 'forwarded' | 'merged'}>`

- [ ] **Step 1: Write the failing tests** with three real journals in temporary folders:

```ts
it('does nothing when the other has nothing new')                 // same head, no commit
it('moves forward without a merge when only the other has changed')
it('merges two that have both changed; each then reaches the same records and entries')
it('merges histories that have crossed: A into B while B into A, then again')
it('refuses histories that do not begin with the same change')    // BAD_RECORD: not the same library
it('refuses to move when our head has moved meanwhile')           // STALE_PLAN, nothing changed
it('refuses a journal whose head does not contain the one received before')  // BAD_RECORD, the ref stays
it('refuses received records, entries or messages that cannot be read')      // BAD_RECORD, our head stays
it('reads a conflict that was settled as shown, where the entry changes and the record does not')
it('reads the writes of samples that came in through an earlier merge')
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Read the changes only one side has with one `git log --raw --no-renames --no-merges --topo-order -z <other>..<head>` and one `cat-file --batch`. That range is only a first guess: git stops walking by commit times, so with a machine's clock wrong it can list changes that both sides have. Leave out every change that a full walk of the other history (`rev-list <other>`) contains. `--no-merges` leaves out only the merges themselves, not what they brought, and they write nothing. When a change altered only one of a sample's two files, record and entry, read the other from that change's tree: without it, some settled conflicts are missed and the merge comes out wrong. Give `git log` no path limit: it would leave out sides of merges. Disable hooks and the owner's settings as for every git call. Received objects are checked with `fetch.fsckObjects=true`.
- [ ] **Step 4: Run them.** Expected: PASS. Commit `feat: merge the journals of two machines`.

---

### Task 6: The library follows merges

**Files:**
- Modify: `src/manager/sample-library.ts` (move pending-change handling to `src/manager/pending-changes.ts` to stay under 500 lines), `src/manager/redo-target.ts`, `src/manager/state-rebuild.ts`
- Test: `test/integration/manager/library-merge.test.ts`, `test/integration/manager/interruption.test.ts`

**Interfaces:**
- Consumes: `settleChange`, `mergeHistory`, `Journal.receive`.
- Produces: `SampleLibrary.mergeFrom(journal: string, machine: string): Promise<ApplyResult>`, for `sync` to use in part 2. Audio that this machine lacks is in `missing`, and arrives in the folder once the store has it.

- [ ] **Step 1: Write the failing tests** with two libraries begun from copies of one data folder, each with its own machine ID:

```ts
it('applies the other library\'s adds, moves, edits and deletes to the folder')
it('puts both versions in the folder when both edited one sample')
it('never overwrites an unrecorded edit of a sample that the other side changed or moved')
it('keeps both versions when an edit begun before the merge is recorded after it')
it('undoes a change of the other machine, and refuses to undo a merge with NOTHING_TO_DO')
it('log by path lists the changes themselves, not the merges that brought them')
it('finishes a merge that was killed before the folder followed, keeping an unrecorded edit')
it('does the same when the note of the folder\'s state is lost too')
it('keeps an unrecorded edit of a copy that the merge drops, as a file that is not in the library')
it('ignores a note of recorded files unless the one change after it is this machine\'s own')
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** `applyLocked` passes its records through `settleChange` before it commits. History is no longer one line: work out what is pending from the changes in the head that the applied change does not contain, not from positions in a list. Go through every reader of `changes` and `deltas` for this and for deltas with no `after`: `changesSince`, `currentState`, `log` and `show` in `sample-library.ts`, `versionsOf` and `rebuildState`, `undo-planner.ts`, `redo-target.ts`, and the CLI's output.
- [ ] **Step 4: Add `mergeFrom` to the operations that `interruption.test.ts` stops at every step, and to the random session test,** with two libraries that merge at random. Run 200 further session seeds in parallel parts.
- [ ] **Step 5: Run the whole suite; commit** `feat: bring the folder up to date after a merge`.

---

### Task 7: Showing and settling conflicts

**Files:**
- Create: `src/manager/conflicts.ts`
- Modify: `src/manager/library-status.ts`, `src/manager/check.ts`, `src/manager/planner.ts`, `src/manager/types.ts`, `src/main.ts`, `src/cli/{args,commands,output}.ts`, `README.md`
- Test: `test/unit/manager/conflicts.test.ts`, `test/integration/cli/cli-conflicts.test.ts`

**Interfaces:**
- Produces:

```ts
export type Conflict =
  | { kind: 'edited-twice'; path: LibraryPath; copies: readonly LibraryPath[] }
  | { kind: 'moved-twice'; path: LibraryPath; others: readonly LibraryPath[] }
  | { kind: 'name-taken'; path: LibraryPath; wanted: LibraryPath; holder: LibraryPath }
  | { kind: 'same-sample'; path: LibraryPath }
  | { kind: 'edited-and-deleted'; path: LibraryPath }
export function describeConflicts(shown: Shown): readonly Conflict[]   // sorted by path
```

`LibraryStatus` gains `conflicts: readonly Conflict[]`. `Operation` gains `{ kind: 'resolve'; path: LibraryPath }`, which accepts what is shown at or below the path; '' means the whole library.

A resolve cannot be undone, so it must be hard to do by mistake and easy to look up:

- `Plan` gains `readonly settles: readonly Conflict[]`: every conflict that the resolve ends, including any outside the path that share a name or a sample with one inside it. Empty for other operations.
- For a resolve, `needsConfirmation` is true when it settles more than one conflict. The question names the number of conflicts, not of samples. `--yes` and `--dry-run` work as for other commands.
- `ChangeMeta` gains `readonly settled?: readonly Conflict[]`, only for a resolve and never empty there. It is checked strictly when read. `log` and `show` print these lines under the change, and `--json` holds them.
- A resolve has no record deltas, so it is committed from `settleAsShown`, not `settleChange`. `Conflict` moves to `src/manager/types.ts`.

- [ ] **Step 1: Write the failing tests.** One for each kind of conflict; writes that differ in change but not in value are not a conflict. For the CLI:

```ts
it('status lists each conflict with what was done and what to do about it')
it('resolve accepts what is shown: the files stay, and status lists no conflict')
it('resolve on a path without conflicts exits 1 and says so')
it('choosing the other version is rm and mv, after which nothing is left to resolve')
it('undo of a resolve is refused with a reason')
it('resolve lists every conflict it settles, also one outside the path that shares a name')
it('resolve asks first when it settles more than one conflict, and changes nothing if the answer is no')
it('resolve of several conflicts without a terminal needs --yes')
it('log and show tell which conflicts a resolve settled, also on another machine after a merge')
it('refuses a resolve whose list of settled conflicts is missing or malformed')   // BAD_RECORD
```

- [ ] **Step 2: Run them, then implement.** A resolve changes no shown record, so there is nothing for `undo` to reverse: `NOTHING_TO_DO`, "the conflict cannot be reopened".
- [ ] **Step 3: `check` compares the journal with itself:** `show(readWrites(x))` must equal `x`; if not, the report lists the samples that differ. Test it with an entry altered by hand.
- [ ] **Step 4: README:** a "Conflicts" section with each kind, its result and how to settle it. Keep the warning against use on a real library.
- [ ] **Step 5: Run the whole suite; commit** `feat: show conflicts and settle them`.

---

### Task 8: Scale and a real library's names

**Files:**
- Create: `test/scale/merge-scale.ts`
- Modify: `docs/scale-results.md`, `package.json` (`scale:merge`)
- Test: `test/scale/scale.test.ts` (300 samples)

- [ ] **Step 1: Write the script.** Two journals from one start with 260,000 records and no audio. One moves a folder of 70%; the other edits 1,000 samples in it, deletes another folder, and moves 1,000 samples elsewhere. Time `receive`, `mergeHistory` and, after it, one ordinary change; print peak memory, of the program and of git. Then merge the other way and compare every record and entry.
- [ ] **Step 2: Run it at 20,000, then 260,000, detached with `nohup`.** Put the measured numbers in `docs/scale-results.md`, with what was not measured. If a merge takes more than 60 seconds, an ordinary change with conflicts present more than 15, or the program needs more than 4 GiB (phase 1 needed about 2.4), report where it goes and stop.
- [ ] **Step 3: Commit** `test: measure merging at 260,000 samples`.

After the last task: the whole suite here and in CI on both systems, and a trial with two scratch copies of a real library, changed differently and merged both ways, with every file compared by content.
