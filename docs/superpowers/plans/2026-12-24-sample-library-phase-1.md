# Sample Library Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Manage one machine's sample library through a TypeScript API and CLI in which a git journal, not the folder, decides every change.

**Architecture:** A bare git repository holds one text record per file. A store holds each distinct content once, named by SHA-256. A projector makes the sample folder match the journal without ever destroying unrecorded edits. Every change is planned first, then applied, so a CLI or a later web app can show its effect.

**Tech Stack:** TypeScript 4.9, Node 22, git, Jest with ts-jest, yargs 17, tsc-alias, tsx.

**Spec:** `docs/superpowers/specs/2026-12-24-distributed-sample-sync-design.md`

## Global Constraints

- Phase 1 only. `sync`, `join`, `hold`, `release`, `edit`, `resolve`, linked folders and the web app are not built here.
- `@/` imports; interfaces first; composition; constructor-injected dependencies; no class inheritance except `Error`.
- No `any`, no `as Type`, no `@ts-ignore`. Files under 500 lines.
- No fallbacks, and no mock data outside tests. Missing tools raise descriptive errors.
- No git hooks, in this repository or the journal. No database.
- Git 2.38 or later. Node 22 or later. macOS and Linux.
- Run git with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so the owner's settings and hooks never apply.
- On macOS, share blocks with `/bin/cp -c`; never rely on Node's `copyFile`, which silently made full copies.
- Stored content is never deleted or modified.
- Tests use only temporary folders. Never read or write a real library or the real config file.
- Commit messages carry no AI attribution. Work stays on `feature/distributed-database`; push after each commit.
- Use tsx, never ts-node.

## Review Focus

- File names with emoji, accents (NFD on disk), leading dashes, quotes or trailing spaces: recorded once, and restored to a name the owner recognises. (Task 6)
- The sample folder's disk is not mounted: every command stops with `FOLDER_UNAVAILABLE`; nothing is reported missing or rewritten into the empty mount point. (Task 8)
- `mv` that only changes letter case (`kick.wav` to `Kick.wav`) works on a case-insensitive disk. (Task 6)
- Two commands started at once, or a command after a crash that left a lock: the second waits for nothing and says who holds the lock; a dead owner's lock is taken over. (Task 5)
- `mv` or `add` onto an existing path, or a folder into itself: refused, with nothing changed. (Task 7)

## File Structure

New code lives in `src/manager/` (API) and `src/cli/`. Existing files in `src/` keep working.

| File | Responsibility |
|---|---|
| `src/manager/types.ts` | Shared types below |
| `src/manager/errors.ts` | `ManagerError` and its codes |
| `src/manager/paths.ts` | Path validation, comparison, clash checks |
| `src/manager/record.ts` | Record text format |
| `src/manager/process.ts` | Running external commands |
| `src/manager/git-journal.ts` | Journal on a bare git repository |
| `src/manager/file-cloner.ts` | Block-sharing and plain copies |
| `src/manager/blob-store.ts` | Content store |
| `src/manager/lock.ts` | One operation at a time |
| `src/manager/folder-state.ts` | The local note of what was written |
| `src/manager/folder-scanner.ts` | Comparing the folder with the note |
| `src/manager/projector.ts` | Making the folder match the journal |
| `src/manager/planner.ts`, `undo-planner.ts` | Turning operations into plans |
| `src/manager/layout.ts` | Where things live; the config file |
| `src/manager/sample-library.ts` | The API: `initLibrary`, `openLibrary` |
| `src/manager/restore.ts`, `check.ts` | Restore and verification |
| `src/cli/main.ts`, `commands.ts`, `output.ts` | CLI |

### Shared types (`src/manager/types.ts`, created in Task 2)

```ts
export type SampleId = string        // lower-case UUID
export type ContentHash = string     // 64 lower-case hex digits
export type ChangeId = string        // git commit hash
export type LibraryPath = string     // relative, "/"-separated, NFC

export interface Content { readonly hash: ContentHash; readonly size: number }
export interface SampleRecord {
  readonly id: SampleId; readonly path: LibraryPath
  readonly content: Content; readonly deleted: boolean
}
export type ChangeKind = 'init' | 'add' | 'edit' | 'move' | 'delete' | 'undo' | 'redo'
export interface ChangeMeta {
  readonly version: 1; readonly kind: ChangeKind; readonly machine: string
  readonly summary: string; readonly target?: ChangeId; readonly path?: LibraryPath
}
export interface Change extends ChangeMeta { readonly id: ChangeId; readonly at: Date }
export interface RecordDelta { readonly before: SampleRecord | null; readonly after: SampleRecord }

export type Operation =
  | { kind: 'add'; sources: readonly string[]; into: LibraryPath }   // into '' means the top level
  | { kind: 'move'; from: LibraryPath; to: LibraryPath }
  | { kind: 'delete'; path: LibraryPath }
  | { kind: 'record'; paths?: readonly LibraryPath[] }
  | { kind: 'undo'; change: ChangeId; path?: LibraryPath }
  | { kind: 'redo'; change: ChangeId; path?: LibraryPath }

export interface Skip { readonly path: LibraryPath; readonly reason: 'changed-since' | 'path-taken' | 'still-changing' }
export interface Ingest { readonly source: string; readonly record: Omit<SampleRecord, 'content'> }
export interface Plan {
  readonly operation: Operation; readonly expectedHead: ChangeId; readonly meta: ChangeMeta
  readonly deltas: readonly RecordDelta[]      // changes whose content is already stored
  readonly ingests: readonly Ingest[]          // content to store when applied
  readonly skipped: readonly Skip[]
  readonly needsConfirmation: boolean          // more than 100 samples affected
}
```

A `move` of a folder and a `delete` of a folder apply to every live sample below the path. A `Plan` is plain JSON data.

---

### Task 1: Project setup

**Files:**
- Modify: `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json`, `jest.config.js`, `.github/workflows/node.js.yaml`
- Delete: `nodemon.json` (it runs a file that no longer exists, through ts-node)
- Test: `test/unit/manager/errors.test.ts`; Create: `src/manager/errors.ts`

**Interfaces:**
- Produces: `class ManagerError extends Error { readonly code: ErrorCode; readonly details: readonly string[] }`, constructor `(code, message, details = [])`. `ErrorCode` is a union of: `BAD_PATH`, `PATH_TAKEN`, `BAD_RECORD`, `COMMAND_FAILED`, `TOOL_MISSING`, `STALE_PLAN`, `LOCKED`, `FOLDER_UNAVAILABLE`, `NO_BLOCK_SHARING`, `UNRECORDED_EDITS`, `UNSUPPORTED_FILE`, `NOT_FOUND`, `NOTHING_TO_DO`, `MISSING_CONTENT`, `ALREADY_EXISTS`, `NEEDS_CONFIRMATION`, `NO_LIBRARY`.

- [ ] **Step 1:** Run `npm ci && npm test`. Expected: 7 suites, 13 tests pass.
- [ ] **Step 2: Write the failing test**

```ts
import {ManagerError} from "@/manager/errors"
test('carries a code and details', () => {
  const e = new ManagerError('BAD_PATH', 'Not allowed', ['../x'])
  expect(e).toBeInstanceOf(Error)
  expect([e.code, e.message, e.details]).toEqual(['BAD_PATH', 'Not allowed', ['../x']])
})
```

- [ ] **Step 3:** Run `npx jest test/unit/manager`. Expected: FAIL, cannot find `@/manager/errors`.
- [ ] **Step 4:** Configure:
  - `tsconfig.json`: `"baseUrl": "."`, `"paths": {"@/*": ["src/*"]}`, `"target"` and `"lib"` `es2022`; remove the `ts-auto-mock` plugin, which is not installed.
  - `jest.config.js`: `moduleNameMapper: {"^@/(.*)$": "<rootDir>/src/$1"}`.
  - `package.json`: `"engines": {"node": ">=22"}`; `"bin": {"sample-library": "dist/cli/main.js"}`; `main` and `types` corrected to `dist/main.js` and `dist/main.d.ts` (the current values point at files the build never makes); `build` becomes `tsc --project tsconfig.build.json && tsc-alias -p tsconfig.build.json`; add dev dependencies `tsc-alias`, `tsx`, `@types/yargs`, and `@types/node` 22; remove `ts-node` and `nodemon`.
  - Workflow: Node `22.x` on `ubuntu-latest` and `macos-latest`; the badge step runs only when `runner.os == 'Linux'`.
- [ ] **Step 5:** Implement `ManagerError`.
- [ ] **Step 6:** Run `npm test && npm run build && node -e "require('./dist/main.js')"`. Expected: all pass, exit 0.
- [ ] **Step 7:** Commit `build: set up the manager module, Node 22 and @/ imports`.

### Task 2: Paths and records

**Files:** Create `src/manager/types.ts`, `src/manager/paths.ts`, `src/manager/record.ts`; Test `test/unit/manager/paths.test.ts`, `record.test.ts`

**Interfaces:**
- Produces: `toLibraryPath(input: string): LibraryPath` (NFC; throws `BAD_PATH`); `pathKey(p: LibraryPath): string` (NFC then `toLowerCase()`); `isUnder(p, folder): boolean` (true for the path itself; `''` contains everything); `rebase(p, from, to): LibraryPath`; `findClashes(records: Iterable<SampleRecord>): readonly (readonly LibraryPath[])[]` over live records; `serializeRecord(r): string`; `parseRecord(id: SampleId, text: string): SampleRecord` (throws `BAD_RECORD`; the ID is the file name, not part of the text); `journalFile(id): string` returning `records/<id 0-2>/<id 2-4>/<id>`.

- [ ] **Step 1: Write the failing tests**

```ts
test.each(['', '/a', 'a//b', './a', 'a/../b', 'a/', 'a\nb', 'a\0b', '.DS_Store', 'x/.DS_Store'])('refuses %j', p =>
  expect(() => toLibraryPath(p)).toThrow(expect.objectContaining({code: 'BAD_PATH'})))
test('stores one Unicode form', () => expect(toLibraryPath('Cafe\u0301/k.wav')).toBe('Caf\u00e9/k.wav'))
test('finds case clashes and file/folder clashes, ignoring deleted', () => {
  expect(findClashes([rec('Kick.wav'), rec('kick.wav')])).toHaveLength(1)
  expect(findClashes([rec('a'), rec('a/b.wav')])).toHaveLength(1)
  expect(findClashes([rec('a.wav'), rec('a.wav', {deleted: true})])).toEqual([])
})
test('has one exact form', () => {
  const text = `sample-record 1\n\n\n\npath Drums/k 1.wav\n\n\n\ncontent ${'a'.repeat(64)} 12\n\n\n\nstate live\n`
  expect(serializeRecord(record)).toBe(text)      // `record` has these values and id ID
  expect(parseRecord(ID, text)).toEqual(record)
})
test.each([
  ['sample-record 1', 'sample-record 2'], ['state live\n', 'state live'], ['state live\n', 'state live\nx\n'],
  ['a'.repeat(64), 'A'.repeat(64)], [' 12\n', ' 012\n'], ['state live', 'state gone'], ['path Drums', 'path ../Drums'],
])('refuses a record with %j changed to %j', (from, to) =>
  expect(() => parseRecord(ID, text.replace(from, to))).toThrow(expect.objectContaining({code: 'BAD_RECORD'})))
```

- [ ] **Step 2:** Run `npx jest test/unit/manager`. Expected: FAIL, modules missing.
- [ ] **Step 3:** Implement. `parseRecord` matches the whole text, then requires `serializeRecord(result) === text`. The blank lines let git merge a move with an edit; keep exactly three between fields.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add library paths and the record format`.

### Task 3: The journal

**Files:** Create `src/manager/process.ts`, `src/manager/git-journal.ts`; Test `test/integration/manager/git-journal.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:

```ts
export interface CommandRunner {
  run(command: string, args: readonly string[], options?: {cwd?: string; input?: Iterable<string | Buffer>; env?: Record<string, string>}): Promise<Buffer>
}   // non-zero exit: COMMAND_FAILED with stderr in details; not installed: TOOL_MISSING
export interface Journal {
  head(): Promise<ChangeId>
  records(at?: ChangeId): Promise<ReadonlyMap<SampleId, SampleRecord>>
  commit(expectedHead: ChangeId, meta: ChangeMeta, records: Iterable<SampleRecord>): Promise<ChangeId>
  changes(): Promise<readonly Change[]>                    // newest first
  deltas(change: ChangeId): Promise<readonly RecordDelta[]>
  contents(): Promise<ReadonlyMap<ContentHash, number>>    // every content in any version, with its size
  problems(): Promise<readonly string[]>                   // git fsck, hooks present, malformed records
}
export class GitJournal implements Journal { constructor(runner: CommandRunner, dir: string, machine: {id: string; name: string}) }
export function createJournal(runner, dir, machine): Promise<GitJournal>   // makes an empty first change of kind 'init'
```

- [ ] **Step 1: Write the failing tests**, each on a fresh temporary journal: `round-trips 3 records`; `records(at) shows an earlier state`; `deltas reports before and after for add, move and delete`; `an unknown change ID throws NOT_FOUND`; `changes returns meta unchanged, including a summary with quotes and accents`; and:

```ts
test('refuses to commit on a stale head', async () => {
  const h = await journal.head()
  await journal.commit(h, meta, [a])
  await expect(journal.commit(h, meta, [b])).rejects.toMatchObject({code: 'STALE_PLAN'})
  expect((await journal.records()).size).toBe(1)
})
test('ignores the owner\'s git settings and has no hooks', async () => {
  // HOME holds a .gitconfig with core.hooksPath pointing at a hook that writes a marker file
  await journal.commit(await journal.head(), meta, [a])
  expect(fs.existsSync(marker)).toBe(false)
  expect(fs.existsSync(path.join(dir, 'hooks'))).toBe(false)
})
```

- [ ] **Step 2:** Run `npx jest test/integration/manager/git-journal`. Expected: FAIL.
- [ ] **Step 3:** Implement:
  - Create with `git init --bare --template= -b main`; set `core.fsync=committed`. Check `git version` is at least 2.38, else `TOOL_MISSING`.
  - The tree also holds a file `format` containing `1\n`; opening a journal with any other value throws `BAD_RECORD`.
  - `commit`: stream to `git fast-import --quiet` on `refs/tmp/<uuid>` starting `from <expectedHead>`, then `git update-ref refs/heads/main <new> <expectedHead>` (failure means `STALE_PLAN`), then delete the temporary ref.
  - The commit message is `<summary>\n\n<meta as one line of JSON>\n`. Author and committer are the machine name and `<machine id>@machine.invalid`.
  - `records`: `git ls-tree -r -z`, then `git cat-file --batch`.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add the git journal`.

### Task 4: Copying and the store

**Files:** Create `src/manager/file-cloner.ts`, `src/manager/blob-store.ts`; Test `test/integration/manager/blob-store.test.ts`

**Interfaces:**
- Produces:

```ts
export interface FileCloner {
  readonly sharesBlocks: boolean
  clone(pairs: readonly {from: string; to: string}[], stagingDir: string): Promise<void>  // creates parent folders; never overwrites
}
export function probeBlockSharing(runner: CommandRunner, dir: string): Promise<boolean>
export function createCloner(runner: CommandRunner, sharesBlocks: boolean): FileCloner
export interface BlobStore {
  has(hash: ContentHash): Promise<boolean>
  pathOf(hash: ContentHash): string                          // <store>/<first 2 digits>/<hash>
  ingest(sources: readonly string[]): Promise<readonly Content[]>   // same order as sources
  verify(hash: ContentHash): Promise<boolean>
}
export function hashFile(file: string): Promise<Content>
```

- [ ] **Step 1: Write the failing tests:** `the same content twice is stored once`; `stored files are mode 0444`; `ingest leaves the source unchanged`; `verify is false after a stored byte is changed`; `clone handles names with a leading dash, quotes and accents`; `clone handles 2,500 pairs, including one source to many targets`; `editing a clone leaves the stored file unchanged`; `an interrupted ingest leaves no file under a final name` (a cloner that throws after copying). And, on macOS only:

```ts
test('clones take no extra space on APFS', async () => {
  // 200 MB of random bytes in the store, cloned to three files
  expect(await probeBlockSharing(runner, dir)).toBe(true)
  expect(usedAfter - usedBefore).toBeLessThan(50 * 1024 * 1024)   // fs.statfs, after sync
})
```

- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement:
  - One process per file takes about 1 ms each; 1,000 per call takes under 0.1 ms. So `clone` calls `cp` with up to 1,000 sources (and at most 200 KB of arguments) into a numbered staging folder, then renames each into place. Sources sharing a base name go in different calls.
  - Commands: macOS sharing `/bin/cp -c`; Linux sharing `cp --reflink=always`; not sharing `cp`. Always pass absolute paths after `--`.
  - `probeBlockSharing`: on Linux, whether `cp --reflink=always` succeeds. On macOS `cp -c` can fall back silently, so copy a 64 MB random file and measure free space; repeat three times and take the majority. Under 16 MB used counts as shared.
  - `ingest`: clone to staging, hash the clone (not the source, which may change), flush it, set mode 0444, rename to its final name, flush the folder. If the name exists, drop the clone.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add the content store with block sharing`.

### Task 5: Layout, lock and folder state

**Files:** Create `src/manager/layout.ts`, `lock.ts`, `folder-state.ts`; Test `test/integration/manager/lock.test.ts`, `folder-state.test.ts`, `layout.test.ts`

**Interfaces:**
- Produces:

```ts
export interface Layout {
  readonly folder: string; readonly data: string       // data is "<folder>.library-data", beside the folder
  readonly journal: string; readonly store: string; readonly staging: string
  readonly aside: string; readonly state: string; readonly lock: string; readonly machine: string
}
export function layoutFor(folder: string): Layout
export interface LibraryConfig { readonly version: 1; readonly folder: string }
export function configFile(env: NodeJS.ProcessEnv): string   // SAMPLE_LIBRARY_CONFIG, else ~/.config/sample-library/config.json
export function withLock<T>(file: string, purpose: string, work: () => Promise<T>): Promise<T>
export interface FolderEntry { readonly id: SampleId; readonly hash: ContentHash; readonly size: number; readonly mtimeMs: number }
export interface FolderState { readonly applied: ChangeId | null; readonly entries: ReadonlyMap<LibraryPath, FolderEntry> }
export function loadState(file: string): Promise<FolderState | null>   // null when absent
export function saveState(file: string, state: FolderState): Promise<void>
```

- [ ] **Step 1: Write the failing tests:** state round-trips and is replaced atomically; a truncated state file throws `BAD_RECORD`; and:

```ts
test('names the holder', async () => {
  await withLock(file, 'moving samples', async () =>
    expect(withLock(file, 'x', async () => 1)).rejects.toMatchObject({code: 'LOCKED', message: expect.stringContaining('moving samples')}))
})
test('takes over from a dead process', async () => {
  // lock file written with the pid of a child process that has exited
  await expect(withLock(file, 'x', async () => 1)).resolves.toBe(1)
})
test('releases after a failure', …)   // second withLock succeeds after the first one's work throws
```

- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The lock is a file created with flag `wx`, holding JSON `{pid, host, purpose}`; take over only when the host matches and `process.kill(pid, 0)` reports no such process. State is JSON lines: a header with `applied`, then one entry per line, then a line `end` so truncation is detectable. Write to a temporary name, flush, rename.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add library layout, lock and folder state`.

### Task 6: Scanning and projecting

**Files:** Create `src/manager/folder-scanner.ts`, `src/manager/projector.ts`; Test `test/integration/manager/projector.test.ts`, `folder-scanner.test.ts`

**Interfaces:**
- Consumes: `BlobStore`, `FileCloner`, `FolderState`.
- Produces:

```ts
export interface FolderScan {
  readonly missing: readonly LibraryPath[]
  readonly edited: readonly {path: LibraryPath; base: FolderEntry}[]
  readonly unknown: readonly LibraryPath[]          // files the journal does not know
  readonly unsupported: readonly string[]           // links, sockets, invalid names
}
export function scanFolder(folder: string, state: FolderState, options?: {rehashAll?: boolean}): Promise<FolderScan>
export interface Projection { readonly state: FolderState; readonly written: number; readonly removed: number; readonly kept: readonly LibraryPath[] }
export interface Projector {
  project(head: ChangeId, records: Iterable<SampleRecord>, state: FolderState): Promise<Projection>
}
export type StepListener = (step: 'staged' | 'moved' | 'removed' | 'placed') => void   // injected; tests throw from it
```

  `kept` lists files left alone because they hold unrecorded edits, or unknown files in the way.

- [ ] **Step 1: Write the failing tests.** Scanner: size change, mtime change with the same content (not edited), missing, unknown, link reported as unsupported, `.DS_Store` ignored, NFD names on disk matched to NFC records; `rehashAll` finds an edit with unchanged size and mtime. Projector:

```ts
test('puts back a missing file')
test('moves without rewriting: inode is unchanged')
test('swaps two paths, and renames kick.wav to Kick.wav')
test('replaces content only when the file on disk is what we wrote', async () => {
  // state says H1; disk holds an edit with the same size and mtime; the journal now says H2
  expect(result.kept).toEqual(['k.wav'])
  expect(read('k.wav')).toBe('edit')              // untouched
  expect(result.state.entries.get('k.wav')?.hash).toBe(H1)   // still based on H1
})
test('a moved file carries its unrecorded edit and its base hash')
test('never overwrites an unknown file in the way')
test('removes folders left empty or holding only .DS_Store')
test('stored content that is missing leaves the old file and throws MISSING_CONTENT')
test.each(['staged', 'moved', 'removed', 'placed'])('interrupted at %s, a second run finishes with the same folder')
```

- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement `project` in this order:
  1. Compare wanted live records with `state`; do nothing for entries whose path and hash match and whose file exists with the recorded size and time.
  2. Clone all new content into staging. Fail here, before touching the folder, if any is missing.
  3. Rename every moved or outgoing file to `aside/<uuid>/`. Moves keep their content and are not rehashed.
  4. Rehash files being replaced or removed. If one is not what the state says, put it back at its old path and add it to `kept`.
  5. Rename moved files, then staged files, to their final paths, mode 0644. If the target exists: adopt it when its hash is the wanted one, otherwise add it to `kept`.
  6. Remove emptied folders and return the new state, with kept edits still holding their old base hash.

  Before starting, return any files found in `aside/` to the path recorded beside them in `aside/<uuid>/manifest.json`, which is written and flushed before step 3.
- [ ] **Step 4:** Run. Expected: PASS on macOS and Linux.
- [ ] **Step 5:** Commit `feat: project the journal onto the sample folder`.

### Task 7: Planning operations

**Files:** Create `src/manager/planner.ts`, `src/manager/undo-planner.ts`; Test `test/unit/manager/planner.test.ts`, `undo-planner.test.ts`

**Interfaces:**
- Consumes: Task 2 types; `FolderScan`.
- Produces:

```ts
export interface PlanInput {
  readonly head: ChangeId; readonly records: ReadonlyMap<SampleId, SampleRecord>
  readonly machine: string; readonly scan: FolderScan
  readonly newId: () => SampleId
}
export function planMove(op, input): Plan
export function planDelete(op, input): Plan
export function planAdd(op, input, folder: string, files: readonly {source: string; relative: string}[]): Plan
export function planRecord(op, input, folder: string, settling: ReadonlySet<LibraryPath>): Plan
export function planUndo(op, input, deltas: readonly RecordDelta[]): Plan
export function planRedo(op, input, undo: {change: Change; deltas: readonly RecordDelta[]}): Plan
```

  These are pure functions. All throw `NOT_FOUND` when a path matches nothing and `NOTHING_TO_DO` when nothing would change.

- [ ] **Step 1: Write the failing tests**

```ts
test('moves every sample under a folder in one plan')
test('refuses to move onto a taken path, differing only by case')      // PATH_TAKEN
test('refuses to move a folder into itself')                            // BAD_PATH
test('refuses to delete a sample with unrecorded edits')                // UNRECORDED_EDITS, path in details
test('asks for confirmation above 100 samples', () => {
  expect(planDelete(op, with100).needsConfirmation).toBe(false)
  expect(planDelete(op, with101).needsConfirmation).toBe(true)
})
test('records an edit made from the current version as an edit')
test('records an edit made from an old version as a new sample beside it', () => {
  // base hash H1, record now H2, path Drums/k.wav, newId() = ID2
  expect(plan.ingests).toEqual([{source, record: {id: ID2, path: 'Drums/k (edited copy).wav', deleted: false}}])
})
test('leaves files that are still changing, as still-changing skips')
test('refuses to add a file already inside the library folder, suggesting record')   // BAD_PATH
test('undoing a move keeps a later edit')
test('undoing an edit keeps a later move')
test('skips a field that changed again, as changed-since')
test('undoing an add deletes the sample only if it is unchanged since')
test('undoing a delete skips a path now used by another sample')        // path-taken
test('undo with a path matches where samples were before or after the change')
test('redo restores exactly what the undo reversed')
```

- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Undo compares `path`, `content` and `deleted` separately: where the current field equals the delta's `after`, set it to `before`. A delta with `before: null` becomes `deleted: true`, and only if the whole record still equals `after`. If ` (edited copy)` is taken, use ` (edited copy 2)` and so on. Every plan's resulting records must pass `findClashes`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: plan changes, undo and redo`.

### Task 8: The API

**Files:** Create `src/manager/sample-library.ts`; Modify `src/main.ts` (export the API and types); Test `test/integration/manager/sample-library.test.ts`, `interruption.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:

```ts
export interface SampleLibrary {
  readonly folder: string
  plan(operation: Operation): Promise<Plan>
  apply(plan: Plan): Promise<ApplyResult>
  finishPending(): Promise<ApplyResult | null>
  status(): Promise<LibraryStatus>
  list(path?: LibraryPath): Promise<readonly SampleRecord[]>        // live, sorted by path
  find(text: string): Promise<readonly SampleRecord[]>              // case-insensitive substring of the path
  log(filter?: {path?: LibraryPath; since?: Date; until?: Date; limit?: number}): Promise<readonly Change[]>
  show(change: ChangeId): Promise<{change: Change; deltas: readonly RecordDelta[]}>
}
export interface ApplyResult { readonly change: ChangeId; readonly affected: number; readonly skipped: readonly Skip[]; readonly kept: readonly LibraryPath[] }
export interface LibraryStatus { readonly head: ChangeId; readonly samples: number; readonly bytes: number; readonly pending: boolean; readonly scan: FolderScan }
export interface LibraryDeps { readonly runner: CommandRunner; readonly now: () => Date; readonly settleMs: number; readonly onStep: (step: ApplyStep) => void }
export type ApplyStep = 'stored' | 'committed' | 'projected' | 'state-saved'
export function initLibrary(folder: string, options: {machineName: string; acceptDoubleSpace: boolean}, deps: LibraryDeps): Promise<SampleLibrary>
export function openLibrary(folder: string, deps: LibraryDeps): Promise<SampleLibrary>
```

- [ ] **Step 1: Write the failing tests**
  - `init` records every file, presets and `meta.json` included, and leaves the folder byte for byte unchanged.
  - `init` refuses links (`UNSUPPORTED_FILE`, all listed), an existing library (`ALREADY_EXISTS`), and a disk without block sharing unless `acceptDoubleSpace` (`NO_BLOCK_SHARING`).
  - An interrupted `init` can simply be run again.
  - `init` on a folder whose names clash (`Kick.wav` and `kick.wav`, on a case-sensitive disk) throws `PATH_TAKEN` and lists both.
  - Deleting a file behind the tool's back: `status` shows it missing, the next `apply` puts it back, and no delete is recorded.
  - Edit a file, then undo an older edit of it: the edit survives and is reported in `kept`; `record` then keeps both versions.
  - Lost state file: unchanged files are recognised by hash; a differing file is treated as an unrecorded edit.
  - A plan applied after another change throws `STALE_PLAN` and changes nothing.
  - A missing folder throws `FOLDER_UNAVAILABLE` from every method; so does a folder that exists but lies on a different disk from its data.
  - `log` with a path includes the change that moved a sample away from it.
  - A file modified less than `settleMs` ago is skipped as `still-changing`.
  - Disk full: a runner whose `cp` fails with "No space left on device" leaves the head and folder unchanged.

```ts
test.each(['stored', 'committed', 'projected', 'state-saved'] as const)('stopped at %s, reopening finishes or forgets the change', async step => {
  await expect(applyStoppingAt(step)).rejects.toThrow('stop')
  const lib = await reopen(); await lib.finishPending()
  const expected = step === 'stored' ? before : after
  expect(await snapshot(folder)).toEqual(expected)      // map of path to content
  expect((await lib.status()).pending).toBe(false)
})
```

  Run that last test for each of the six operation kinds.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. `apply`, under the lock: finish pending work; check the head equals `plan.expectedHead`; ingest, and refuse a source whose size or time changed since planning; commit; project; save state. `pending` means `state.applied` differs from the head. `init` builds the data folder as `<folder>.library-data.partial`, clones the whole folder in batches, and renames it when complete. A leftover `.partial` holds only our own clones and may be removed. The default `settleMs` is 5000.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add the sample library API`.

### Task 9: Restore and check

**Files:** Create `src/manager/restore.ts`, `src/manager/check.ts`; Modify `src/manager/sample-library.ts`; Test `test/integration/manager/restore-check.test.ts`

**Interfaces:**
- Produces, added to `SampleLibrary`: `restore(change: ChangeId, to: string): Promise<{written: number}>`; `check(): Promise<CheckReport>` where `CheckReport = {readonly ok: boolean; readonly missing: readonly ContentHash[]; readonly damaged: readonly ContentHash[]; readonly journal: readonly string[]; readonly edited: readonly LibraryPath[]; readonly sharesBlocks: boolean}`.

- [ ] **Step 1: Write the failing tests:** restore after a move, an edit and a delete matches the original byte for byte; restore refuses a non-empty target (`ALREADY_EXISTS`) and one inside the library (`BAD_PATH`); with stored content missing or damaged, restore throws `MISSING_CONTENT`, lists every affected path and writes nothing; `check` finds a damaged file, a missing old version, a hook file added to the journal, and an edit with unchanged size and time; `check` on a healthy library is `ok`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Restore verifies every hash before writing, builds beside the target, then renames.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add restore and check`.

### Task 10: The CLI

**Files:** Create `src/cli/main.ts`, `src/cli/commands.ts`, `src/cli/output.ts`; Modify `README.md`; Test `test/integration/cli/cli.test.ts`

**Interfaces:**
- Consumes: `initLibrary`, `openLibrary`, `configFile`.
- Produces: `runCli(argv: readonly string[], io: {out: (line: string) => void; err: (line: string) => void; confirm: ((question: string) => Promise<boolean>) | null; env: NodeJS.ProcessEnv; cwd: string}): Promise<number>`.

Commands: `init <folder> [--name] [--accept-double-space]`, `add <files..> [--into]`, `mv <from> <to>`, `rm <path>`, `record [paths..]`, `status`, `ls [path]`, `find <text>`, `log [path] [--since] [--until] [--limit]`, `show <change>`, `undo <change> [path]`, `redo <change> [path]`, `restore --at <change> --to <folder>`, `check`. Global: `--yes`, `--dry-run`, `--json`.

Exit codes: 0 done; 1 error; 2 bad usage; 3 confirmation needed but not given; 4 done, with some files skipped or kept.

- [ ] **Step 1: Write the failing tests**, calling `runCli` with a temporary config:

```ts
test('a full session', async () => {
  expect(await cli('init', folder)).toBe(0)
  expect(await cli('mv', 'Drums', 'Kits/Drums')).toBe(0)
  const change = JSON.parse(await out('log', '--json', '--limit', '1'))[0].id
  expect(await cli('undo', change)).toBe(0)
  expect(await snapshot(folder)).toEqual(original)
})
test('rm of 101 samples without a terminal needs --yes')        // exit 3, nothing changed
test('--dry-run lists the effect and changes nothing')
test('an unknown command exits 2; a missing library exits 1 and names the init command')
test('a path under the library folder may be given absolutely or relative to it')
test('kept and skipped files are listed, with exit 4')
test('--json prints one JSON value and nothing else')
```

  Also one test that builds the package and runs `node dist/cli/main.js --help`, expecting exit 0.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Change IDs may be shortened to any unique prefix of at least 7 digits. Confirmation text: `This affects <n> samples. Continue?`. Errors print the message, then each detail on its own line.
- [ ] **Step 4:** Add to `README.md`: what the tool does, the commands above, where data lives, and that it is for one machine so far. Do not call it production-ready.
- [ ] **Step 5:** Run `npm test && npm run build`. Expected: PASS.
- [ ] **Step 6:** Commit `feat: add the sample-library command line`.

### Task 11: Scale

**Files:** Create `test/scale/scale.ts`, `docs/scale-results.md`; Modify `package.json` (script `scale`: `tsx --tsconfig tsconfig.json test/scale/scale.ts`)

**Interfaces:** Consumes the API of Tasks 8 and 9.

- [ ] **Step 1:** Write the script. It takes `--count` (default 20000), makes that many distinct 4 KB files with invented names 3 folders deep in a temporary folder, and prints the time for: init; status with nothing changed; list; find; moving a folder holding 70% of the samples; undoing it; recording one edit; check. Then it verifies the folder against the expected content and removes its temporary files.
- [ ] **Step 2:** Run `npm run scale`. Expected: every step completes and the final comparison passes.
- [ ] **Step 3:** Run `npm run scale -- --count 260000`, detached with `nohup`, writing to a log. Confirm 5 GB free first.
- [ ] **Step 4:** Record the measured times, machine and disk type in `docs/scale-results.md`. If `status` with nothing changed takes over 10 seconds, or `find` over 5, stop and report it before continuing.
- [ ] **Step 5:** Commit `test: measure the library at 260,000 samples`.

## After the last task

Run the whole suite on this Mac and in CI on Linux and macOS. Then try the CLI on a scratch copy of a real library, never the original. Converting a real library waits for phase 2.
