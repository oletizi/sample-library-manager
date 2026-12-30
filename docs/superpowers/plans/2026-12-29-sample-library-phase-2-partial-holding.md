# Sample Library Phase 2, Part 3: Holding Part of the Library Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each machine chooses which folders of the library it holds. It still has the whole history and can search and change everything, and it gives up audio only after an archive has just proved that it has it.

**Architecture:** Each machine's choice is a short list of rules in the journal, which only that machine writes, so two versions of it never compete. Where folders were moved since, the rules are followed through the history when they are read, and nothing is written for that. One function turns a history and a machine into the samples that belong there, and the folder, `status`, `check`, `sync` and `join` all ask it. Letting go has two steps: the files leave the sample folder at once, and the stored audio goes at the end of a later `sync`, once an archive has read and hashed its own copy.

**Tech Stack:** As before. No new package.

**Spec:** `docs/superpowers/specs/2026-12-24-distributed-sample-sync-design.md`, sections "Holding part of the library", "Syncing" (table of states), "Safety" and "Tests that must pass".

## Global Constraints

- All constraints of parts 1 and 2 hold: `@/` imports; interfaces first; composition; no `any`, `as Type` or `@ts-ignore`; files under 500 lines; no fallbacks; no mock data outside tests; no hooks; no database; tests use only temporary folders; commit messages carry no AI attribution.
- Stored audio is deleted in one place only (Task 6), and only if an archive answered in this very sync, and on this very question, that it read the audio and the hash was right. `archived/<ID>`, `lacking` and `adopt` are no proof.
- "Not held here" is never told as missing, deleted or damaged, and never fetched.
- An unrecorded edit is never removed, wherever its sample belongs.
- A sync still changes only this machine's sample folder and store.
- No contact with any machine but loopback in Tasks 1 to 9. Task 10 begins only when the owner says so.
- No host names, user names or private paths of the owner in code, tests, documents or commits.
- No real library is converted. Trials use copies.

## Decisions

Numbers 1 to 4 differ from the spec or add to it, and are for the owner to confirm. Task 1 amends the spec to match.

1. **`release` works at once, also without a network, and frees the space later.** The spec has it refuse unless the archive has verified every version. Instead the files leave the sample folder at once, and the stored audio stays until a `sync` reaches an archive that confirms it. The protection is the same, and there is one way of letting go for all cases: a sample that somebody moves out of a held folder has to leave in the same way. `status` tells how much is waiting to go. `release` is still refused if there are unrecorded edits below the folder.
2. **A change may need audio that is not here.** The spec wants `undo` to work for any sample, held or not. So `undo` and `redo` are accepted if every content that they bring back is in this machine's store or was confirmed by an archive. If the sample belongs here, its file comes with the next `sync`. Otherwise it is refused as today.
3. **`hold` and `release` are not undone with `undo`.** Each is reversed by typing the other, and `undo` says so.
4. **Rules are for folders, and a machine without rules holds everything.** Naming a single sample is refused, with its folder as the advice.
5. **An archive has no rules.** `machine --archive` is refused while there are any, and `hold` and `release` are refused on an archive.
6. **Rules follow moved folders when they are read.** Move changes say what was moved where, as data. A rule is followed through every move that its machine had not seen when it wrote the rules. When in doubt, more is held and not less.
7. **Format 3 and protocol 2.** Format 2 is not converted, as no real library exists. The existing message for other versions covers both.
8. **Older versions follow their sample.** All versions of samples that do not belong here go. Those of samples that do belong here stay if they are here. `sync --all-versions` fetches every version of the samples that belong here.

## Review Focus

- A folder is released here while another machine moves it elsewhere, and both sync: it stays released under its new name, and nothing is fetched. (Tasks 1 and 4)
- The archive says that it has the audio, but its copy is damaged on the disk: nothing is deleted here, and the sync names it. (Tasks 5 and 6)
- `release` is typed with an unrecorded edit in the folder, or a DAW saves one a moment later: the edit stays, with its file. (Tasks 3 and 6)
- The same sound is in a held folder and in a released one: the store keeps it. (Task 6)
- A laptop joins with one folder chosen and little free space: only that folder is counted and fetched. (Task 4)

## How the rules work

A rule is a folder and whether it is held. For a path, the rule with the longest folder at or above it counts, compared by `pathKey`. If there is none, the path is held. `''` is the whole library.

`hold X` removes the rules at and below X, then adds "held" for X unless that is so already without it. `release X` does the same with "released". `hold X Y --only` replaces all rules by `'' released, X held, Y held`.

**Following moves.** Let C be the change that last wrote the machine's rules. The moves that count are those in the history of the head and not in that of C, each after those it was made after.

- A `move` maps `from` to `to`. An `undo` or `redo` without a path maps the other way round from the change in its `target`, which can itself be an undo. One with a path maps nothing.
- Each rule starts with the name that it was written with.
- For a rule that holds, a move adds a name for each name at or below `from`. It counts at each of its names that has live samples, or at its last name if none has.
- A rule that releases has one name at a time. A move changes it if that name is at or below `from`, and other moves do not concern it. So a new folder that later gets the old name, and is moved in its turn, does not take the rule along.
- If two rules end at one folder, the one that holds wins.

So if two machines moved a held folder to two places, both are held. If an undo could not take every sample back, both places are held.

## File Structure

| File | Responsibility |
|---|---|
| `src/manager/holding/rules.ts` | What a rule is; which one counts; adding, removing and normalising |
| `src/manager/holding/follow.ts` | Following rules through moves |
| `src/manager/holding/rules-file.ts` | The one text of a machine's rules in the journal |
| `src/manager/holding/part.ts` | **The one place** that tells what belongs on a machine |
| `src/manager/holding/planner.ts` | Plans for `hold` and `release` |
| `src/manager/holding/leaving.ts` | Which stored audio nobody here needs, and letting go of it |
| `src/manager/journal/moves.ts` | Which folders were moved between two changes |
| `src/manager/sync/confirming.ts` | An archive reading what it is asked to confirm |
| `src/cli/holding-commands.ts`, `holding-lines.ts` | The command line |

`sample-library.ts` (442 lines) and `git-journal.ts` (427) are near the limit: new work goes into the files above, and they only pass it on.

---

### Task 1: The rules, and the spec

**Files:**
- Create: `src/manager/holding/rules.ts`, `src/manager/holding/follow.ts`, `src/manager/holding/rules-file.ts`
- Modify: the spec, for Decisions 1 to 4 and 6
- Test: `test/unit/manager/holding/rules.test.ts`, `follow.test.ts`, `rules-file.test.ts`

**Interfaces:**
- Produces:

```ts
export interface HoldRule { readonly folder: LibraryPath; readonly held: boolean }   // '' is the whole library
export type Rules = readonly HoldRule[]                                               // normalised, sorted by folder
export function isHeld(rules: Rules, path: LibraryPath): boolean
export function withHeld(rules: Rules, folders: readonly LibraryPath[], held: boolean): Rules
export function onlyHeld(folders: readonly LibraryPath[]): Rules
export interface FolderMove { readonly from: LibraryPath; readonly to: LibraryPath }
export function followMoves(rules: Rules, moves: readonly FolderMove[], live: Iterable<LibraryPath>): Rules
export function serializeRules(rules: Rules): string
export function parseRules(machine: string, text: string): Rules                      // BAD_RECORD unless it is exactly what serializeRules writes
```

The text has one line for each rule, sorted by folder as plain strings: `hold "Drums"` or `release ""`, the folder as `JSON.stringify` writes it. No rules are no file, so an empty text is BAD_RECORD.

- [ ] **Step 1: Write the failing tests.**

```ts
const [hold, release] = [true, false].map(held => (folder: string): HoldRule => ({folder, held}))

it('without rules everything is held')
it('the longest folder counts, whatever the letter case', () => {
    const rules = [release(''), hold('Drums'), release('Drums/Old')]
    expect(['Bass/a.wav', 'Drums/a.wav', 'drums/OLD/a.wav', 'Drums/Older/a.wav'].map(path => isHeld(rules, path)))
        .toEqual([false, true, false, true])
})
it('a rule for a folder replaces those below it, and none is kept that changes nothing', () => {
    expect(withHeld([hold('Drums/Old'), release('Drums')], ['Drums'], true)).toEqual([])
    expect(withHeld([], ['Drums', 'Drums/Old'], false)).toEqual([release('Drums')])
})
it('only some folders', () => expect(onlyHeld(['Drums', 'Bass'])).toEqual([release(''), hold('Bass'), hold('Drums')]))

it('follows a folder, and one above it', () => {
    expect(followMoves([release('Drums/Old')], [{from: 'Drums', to: 'Kits'}], ['Kits/Old/a.wav'])).toEqual([release('Kits/Old')])
})
it('leaves the rule of a folder from which only a part was moved')
it('two places after moves that knew nothing of each other: both are held', () => {
    expect(followMoves([release(''), hold('A')], [{from: 'A', to: 'B'}, {from: 'A', to: 'C'}], ['C/x.wav', 'B/y.wav']))
        .toEqual([release(''), hold('B'), hold('C')])
})
it('the same for a released folder: only the first of the two places is released')
it('a released folder was moved, and a new one with its old name is moved too: the rule stays with the first one')
it('a move there and back gives the rules as they were')
it('two rules that end at one folder: held wins')
it('refuses any text but its own: another order, a rule twice, a rule that changes nothing, no last line break, another form of Unicode')
```

  Then 2,000 random lists with random moves: the result is always normalised, `parseRules(serializeRules(x))` equals `x`, and if one folder gets a new name beside the old one, each live path is held after it if and only if it was before. (A folder that is moved into a released one is released, unless it has a rule of its own.)

- [ ] **Step 2: Run them; they fail** as the modules are missing: `npx jest --coverage=false test/unit/manager/holding`
- [ ] **Step 3: Implement,** as told in "How the rules work".
- [ ] **Step 4: Run them; they pass.** Amend the spec: "Holding part of the library", the `release` line of "Safety", and the state table, which gains "Leaving: not wanted here, but no archive has confirmed it since".
- [ ] **Step 5: Commit** `feat: rules for which folders a machine holds`.

---

### Task 2: The rules in the journal

**Files:**
- Create: `src/manager/journal/moves.ts`
- Modify: `src/manager/types.ts`, `src/manager/journal/{format,change-meta,git-journal,side-reader,received-check,journal-reader}.ts`, `src/manager/merge/{merge,types,history-merger}.ts`, `src/manager/planner.ts` (`planMove`)
- Test: `test/integration/manager/journal-holding.test.ts`, `test/unit/manager/journal/change-meta.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
export type ChangeKind = /* as before */ | 'hold' | 'release'
// ChangeMeta gains, always there for a move and for nothing else:
readonly moved?: FolderMove
// ShownDelta gains: the rules that this change writes, by machine; null removes the file.
readonly holdings?: ReadonlyMap<string, Rules | null>
// Side gains: the same for what this side wrote since the histories parted, the newest of each machine.
readonly holdings: ReadonlyMap<string, Rules | null>
// Shown gains: readonly holdings: ReadonlyMap<string, Rules>
// Journal gains:
/** What a machine wrote last in the history of `at`, and the change that did; `rules` is empty if it holds everything. */
writtenRules(machine: string, at?: ChangeId): Promise<{readonly rules: Rules; readonly writtenBy: ChangeId | null}>
/** The moves that `head` leads to and `known` does not, each after those that it was made after. */
movesSince(known: ChangeId, head: ChangeId): Promise<readonly FolderMove[]>
```

The file is `holdings/<machine ID>`. `FORMAT` is `'3\n'`; format 1 and 2 give the message for earlier versions. The head comment of `format.ts` gains the text of rules, how moves are followed, and the rules below.

What other machines refuse, in `checkReceived`:

| Change | May alter `holdings/` |
|---|---|
| `hold`, `release` | Exactly the file of its own `machine`, and nothing else at all |
| `merge` | Each file is as the change that counts has it, see below. That need not be so in either parent |
| any other | Nothing |

Which rules of a machine count is told by the history alone: of its `hold` and `release` changes that no other of them came after, the one with the highest change ID. Mostly there is only one. There are two if a machine was put back from a backup and changed its rules before its next sync. A merge takes the file as that change left it, so all machines agree, in whatever order they merge.

- [ ] **Step 1: Write the failing tests.**

```ts
it('writes, reads and removes the rules of a machine, and tells which change wrote them last')
it('a merge takes the rules from the side that wrote them, whichever machine merges')           // both directions, equal records and holdings
it('three machines with rules of their own merge in every order and have the same rules')
it('two histories that both wrote the rules of one machine: the change with the highest ID counts, whoever merges and in every order')
it('moves since a change: with merges, an undo, an undo of the undo and a redo; not one with a path')
it('moves are complete and in order where a clock was wrong')
it.each([
    ['a hold that also alters a record'], ['a hold that alters the rules of another machine'], ['an add that alters rules'],
    ['rules that are not in their one form'], ['a merge with rules that neither parent has'], ['a merge with the older rules of the two'],
    ['a move without `moved`'], ['a delete with `moved`'], ['a file holdings/x/y'],
])('refuses %s, and keeps the ref where it was')
it('a journal in format 2 is refused as one of an earlier version')
```

- [ ] **Step 2: Run them; they fail.**
- [ ] **Step 3: Implement.** `changesSince` is used for both sides and for the moves, because of its care with wrong clocks. `movesSince` reads the change in `target` by its ID, as it can be older than `known`.
- [ ] **Step 4: Run them, then the random merge tests of part 1** with rules added to their machines: `npx jest --coverage=false test/unit/manager/merge test/integration/manager`. All pass.
- [ ] **Step 5: Commit** `feat: each machine's folders are recorded in the journal`.

---

### Task 3: `hold` and `release` on one machine

**Files:**
- Create: `src/manager/holding/part.ts`, `src/manager/holding/planner.ts`, `src/cli/holding-commands.ts`, `src/cli/holding-lines.ts`
- Modify: `src/manager/{pending-changes,library-status,check,sample-library,types,state-rebuild}.ts`, `src/manager/sync/{placing,sharing}.ts`, `src/cli/{args,commands,output,in-the-way-lines}.ts`
- Test: `test/integration/manager/holding.test.ts`, `test/integration/cli/cli-holding.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces:

```ts
/** What belongs on one machine, as of one head. */
export interface Part {
    readonly rules: Rules                                                     // followed through the moves since
    holds(path: LibraryPath): boolean
    /** The live samples that belong there. */
    of(records: ReadonlyMap<SampleId, SampleRecord>): readonly SampleRecord[]
}
export function partOf(journal: Journal, machine: string, head: ChangeId, records: ReadonlyMap<SampleId, SampleRecord>): Promise<Part>

// Operation gains:
| { kind: 'hold'; folders: readonly LibraryPath[]; only: boolean } | { kind: 'release'; folders: readonly LibraryPath[] }
// Plan gains, for every operation: how many files would leave this machine's folder, and how many samples begin to belong here.
readonly here: { readonly leaving: number; readonly arriving: number }
// LibraryStatus gains:
readonly notHeld: { readonly samples: number; readonly bytes: number }       // live, and do not belong here
// SampleLibrary gains, and `list` and `find` give for each sample whether it belongs here:
holding(): Promise<Rules>
export interface ListedSample extends SampleRecord { readonly held: boolean }
```

  - CLI: `hold [folders..] [--only]`, `release <folders..>`. `hold` without folders lists the rules, or says that everything is held. `ls` and `find` add "(not on this machine)". `hold` and `release` ask like `mv` does above 100 samples.

"Every live sample is here" is assumed in these places, and each now asks `partOf`: `followHead` and `finish` (what is given to `project`), `findWaiting`, `missingOf`, `compare` and `missing` and `affected` in `check.ts`, `state-rebuild.ts`, `placingHere`. `neededOf`, `needed` and `placingThere` follow in Task 4. A file whose sample does not belong here is removed like that of a deleted sample, by the same code with the same care.

- [ ] **Step 1: Write the failing tests.**

```ts
it('release takes the files out of the folder, and nothing out of the store or the library')
it('status: nothing is missing or waiting, and notHeld has the count and the bytes')
it('check on it is ok, also once the store lacks that audio')
it('hold puts the files back from the store')
it('a sample moved into a released folder leaves, and one moved out of it arrives; the plan of the mv says so')
it('a sample added to a released folder is recorded and stored, and its file is not in the folder; the plan says so')
it('a new file at the path of a sample that is not held cannot be recorded, and status does not say that the sample will be put there')
it('moving a released folder keeps it released, and so does the undo of that')
it('release is refused with an unrecorded edit below, naming it, and nothing is recorded')
it('an edit made between plan and apply stays in the folder and is told as kept')
it('files of other programs and new files stay, and so does the folder that they are in')
it('killed after each step of a release and run again: folder and state are right')
it('the state file lost with a part released: nothing comes back and nothing is taken for an edit')
it('hold and release on an archive are refused, and so is machine --archive with rules; both name what to type')
it('undo of a hold or release is refused and names the command that reverses it')
it('release of a single sample is refused and names its folder; of a folder that the library does not have too')
it('release of what is released already is NOTHING_TO_DO')
```

- [ ] **Step 2: Run them; they fail.**
- [ ] **Step 3: Implement.** If there are no rules, `partOf` returns before it asks git for moves.
- [ ] **Step 4: Search for what was missed:** `grep -rnE "liveOf|liveContents|!record\.deleted|deleted === false" src/manager`. For each hit, the report says whether it means the library or this machine.
- [ ] **Step 5: Run the whole suite; commit** `feat: hold and release folders on a machine`.

---

### Task 4: Sync and join only what belongs

**Files:**
- Modify: `src/manager/sync/{sync,placing,session,audio-transfer,contents}.ts`, `src/manager/join.ts`, `src/manager/joining-file.ts`, `src/cli/{sync-commands,sync-lines,args}.ts`
- Test: `test/integration/sync/sync-part.test.ts`, `test/integration/sync/join-part.test.ts`

**Interfaces:**
- Consumes: `partOf`, `withHeld`, `onlyHeld`.
- Produces: `JoinOptions.hold?: readonly LibraryPath[]`; CLI `join <address> --to <folder> [--hold <folder>]..`. `placingThere(journal, theirs, lacks, machine)` gains the ID of the other machine.

What is fetched: the contents of samples that belong here; with `--all-versions` every version of those; on an archive everything, as before. What is sent to a machine that is no archive: the contents of samples that belong there by its own rules, as far as our history has them. What it lacks beyond that, it fetches itself.

`join --hold` records a `hold` change in this machine's own journal before anything is fetched. `joining.json` keeps the folders, and a join that goes on with others is refused, as with another machine today. A folder that the library does not have is refused before anything is made.

- [ ] **Step 1: Write the failing tests.**

```ts
it('fetches nothing of a released folder, and does not tell it as missing')
it('sends to a machine only what belongs there, and to an archive everything')
it('a folder released here and moved on another machine stays released under its new name')
it('a held folder moved on another machine stays held, and nothing is fetched again')
it('a sample moved by another machine into a held folder comes, and one moved out leaves the folder')
it('hold of a folder whose audio is not here: status tells it as missing until the next sync, which brings it')
it('--all-versions brings every version of what belongs here, and nothing else')
it('join --hold brings only those folders, and counts only their space')
it('that join killed at every step and run again; with other folders it is refused')
it('the rules of a machine are known on every other after a sync')
it('an unrecorded edit of a sample that another machine moved to a released folder stays, and can be recorded')
```

- [ ] **Step 2: Run them; they fail.**
- [ ] **Step 3: Implement; the tests pass.**
- [ ] **Step 4: Run the whole suite; commit** `feat: sync and join only the folders that a machine holds`.

---

### Task 5: An archive proves what it has

**Files:**
- Create: `src/manager/sync/confirming.ts`
- Modify: `src/manager/sync/{wire,peer-link,peer-service,session,limits}.ts`, `src/cli/peer-command.ts`
- Test: `test/integration/sync/confirming.test.ts`

**Interfaces:**
- Produces: `PROTOCOL = 2`, and the verb `peer confirm <asker>`, which takes contents as `lacking` does.

```ts
export interface ConfirmAnswer {
    readonly asked: number
    readonly machine: MachineIdentity                 // as it is now, so that a role taken away meanwhile counts
    readonly sound: readonly ContentHash[]            // read just now, with the right hash and size
}
// PeerLink gains:
confirm(contents: readonly Content[]): Promise<ConfirmAnswer>
// Session gains: empty if it is no archive, is not open, or answers anything but a whole answer.
confirm(contents: readonly Content[]): Promise<ReadonlySet<ContentHash>>
```

The archive reads each file through `BlobStore.condition`, and notes as damaged what is. The question goes in batches of at most 1,000 files or 1 GiB, so that a cut connection costs one batch. One batch may take 30 minutes.

- [ ] **Step 1: Write the failing tests.**

```ts
it('confirms what it reads with the right hash, and not what is missing, damaged with its size kept, or unreadable')
it('notes the damage there, so that its next sync fetches that anew')
it('a machine that is no archive any more confirms nothing')
it('a hash that was not asked for, one twice, or a wrong count is PEER_FAILED, and nothing is confirmed')
it('a connection cut in the second batch keeps the answers of the first')
it('a machine with protocol 1 is told to be updated')
```

- [ ] **Step 2: Run them; they fail. Step 3: Implement. Step 4: They pass; run `test/integration/sync`.**
- [ ] **Step 5: Commit** `feat: ask an archive to read what it has`.

---

### Task 6: Letting go of stored audio

**Files:**
- Create: `src/manager/holding/leaving.ts`
- Modify: `src/manager/blob-store.ts`, `src/manager/sync/{sync,types,sharing}.ts`, `src/cli/{sync-lines,holding-lines,output}.ts`
- Test: `test/integration/sync/leaving.test.ts`

**Interfaces:**
- Consumes: `partOf`, `Session.confirm`, `Journal.samples`, `PendingChanges.finish` and `peekState`.
- Produces:

```ts
/** Stored contents that the history knows and nothing here needs. Empty on an archive and on a machine without rules. */
export function findLeaving(deps, at: ChangeId): Promise<readonly Content[]>
// BlobStore gains, called from leaving.ts only:
drop(hash: ContentHash): Promise<void>
// SyncReport gains:
readonly released: { readonly files: number; readonly bytes: number }         // audio that this sync let go of
readonly stillLeaving: { readonly files: number; readonly bytes: number }     // audio that waits for an archive
// Sharing gains the same `stillLeaving`, worked out without asking anybody.
```

A stored content may go only if it is in the history, and is **none** of these:

- a version, old or current, of a sample that belongs here, or of a deleted one whose last path does
- what an entry of the folder's state has, such as a file that was kept
- what the history does not know: that is not ours to judge

**Order,** as the last step of a sync, after everything was sent and delivered: find what may go; ask each archive in this sync, without any lock; then take the library's lock, finish what is pending, find anew what may go, and drop only what is in both lists and was confirmed. `sync.lock` is held all the time, so no other sync fetches or sends meanwhile.

- [ ] **Step 1: Write the failing tests.**

```ts
it('a sync with the archive lets go of a released folder, and says how much space that was')
it('without an archive in reach nothing goes; sync and status say how much is waiting, and the exit code does not change for it')
it('nothing goes that the archive has damaged, and the sync names those samples')
it('a sound that a held sample has too stays, as does one that a held sample had before')
it('all versions of released samples go, also of deleted ones')
it('the audio of a file that was kept in the folder stays')
it('stored audio that the history does not know stays')
it('a folder held again while the archive reads: nothing of it goes')      // through onStep
it('killed between two files and run again: the rest goes, and check is ok')
it('a sample moved out of a held folder by another machine leaves the store in the same sync')
it('hold after that fetches it again, byte for byte')
it('an archive and a machine without rules never drop anything')
it('blob-store drop is called from leaving.ts only')                          // reads the sources
```

- [ ] **Step 2: Run them; they fail. Step 3: Implement. Step 4: They pass; run the whole suite.**
- [ ] **Step 5: Commit** `feat: free the space of released folders once an archive has proved that it has them`.

---

### Task 7: Changing what is not here

**Files:**
- Modify: `src/manager/sample-library.ts` (`requireContent`), `src/manager/sync/sharing.ts`, `src/cli/output.ts`
- Test: `test/integration/manager/not-held-changes.test.ts`, `test/integration/cli/cli-holding.test.ts`

**Interfaces:**
- Consumes: `heldByOtherArchives(layout, peers)`.
- Produces: `ApplyResult.toFetch: readonly LibraryPath[]`, samples that belong here and whose audio comes with the next `sync`.

`requireContent` accepts a content that this store lacks if an archive has confirmed it, by the list from the last sync. This goes for `undo`, `redo` and `import`. Stored audio that is damaged stays refused, as today.

- [ ] **Step 1: Write the failing tests.**

```ts
it('mv, rm and find work for samples that are not held')
it('undo of a delete in a released folder is recorded and brings no file')
it('undo of an edit whose older version only the archive has: recorded, told as to fetch, and there after the next sync')
it('until then the file in the folder stays as it is, and status tells the sample as missing')
it('without the word of an archive it is refused as before, and nothing is recorded')
it('restore names the audio that is not here and writes nothing')
```

- [ ] **Step 2: Run them; they fail. Step 3: Implement. Step 4: They pass; run the whole suite.**
- [ ] **Step 5: Commit** `feat: undo works for audio that only the archive has`.

---

### Task 8: Random sessions with rules

**Files:**
- Modify: `test/integration/sync/fleet*.ts`, `session-sync.ts`, `session-sync-random.test.ts`

- [ ] **Step 1: Add the steps** `hold`, `hold --only` and `release` of random folders, and a join with `--hold`, on machines that are no archive. The rule that sound audio is never lost from a store becomes: what is gone from a store was sound on an archive at that moment.
- [ ] **Step 2: At the end check** also that each folder has exactly the samples that belong there; that no store has audio that could go, once a last sync reached the archive; that all machines have the same rules for each machine; and that every version that any surviving machine ever had is on the archive.
- [ ] **Step 3: See it catch faults.** Break the program in four ways, one at a time, and note in the report which check failed: skip `confirm`; drop without looking anew under the lock; ignore entries of kept files; do not follow moves.
- [ ] **Step 4: Run 200 seeds once, split over processes,** and keep the suite's own share under a minute. Commit `test: random sessions with folders held and released`.

---

### Task 9: Scale and README

**Files:**
- Modify: `test/scale/sync-scale.ts`, `docs/scale-results.md`, `README.md`

- [ ] **Step 1: Measure over loopback** at 20,000 and 260,000 samples, with 70% released: `status`, a sync with nothing to do, `release`, following a move of 70% of the library; with real files at 20,000 also the sync that lets go. Run detached with `nohup`. More than a tenth slower than now without rules is a fault to be found.
- [ ] **Step 2: README:** a section "Keep only some folders on a machine" with `join --hold`, `hold`, `release` and when the space becomes free; the commands table; `status`; wiping a machine; that all machines have to be updated and that libraries of the earlier format are not read. Say that the archive's backup is now the only second copy of what only the archive holds.
- [ ] **Step 3: Commit** `docs: how to keep only some folders on a machine`.

---

### Task 10: Between real machines

**Begins only when the owner says so.** It takes the place of what is left of the trial in part 2.

- [ ] **Step 1:** Agree with the owner on the machines, and on one scratch folder on each, with a config file of its own.
- [ ] **Step 2: With a copy of the whole library:** one machine as the archive; join a second with two folders; change on both; release, sync, and see the space become free; hold again. Compare every file by content.
- [ ] **Step 3: On the machine that is to be the archive:** its Node, its rsync, the disk that the library is to be on, and how long a sync and a `check` take there.
- [ ] **Step 4: Open samples of a copy in a DAW,** with a part released, and see what it writes.
- [ ] **Step 5: Report to the owner, and remove exactly the scratch folders that were made,** after the owner has agreed.

After the last task: the whole suite here and in CI on both systems.

## Left for later

- Linked folders (part 4). A trial showed that ext4 needs twice the space, so they matter on Linux machines that hold much. Holding fewer folders may be enough.
- Rules for single samples, for file types, or by size.
- Fetching the audio of one sample now, without a whole sync.
- Letting go of older versions of samples that are held.
