# Distributed sample library: design

Status: draft, awaiting approval. Replaces the earlier git-annex design on this branch.

Items marked **(proposed)** are the author's calls, not something the owner has asked for.

## Intent

The owner keeps a sample library across several music workstations (macOS and Linux). It used to be synced through cloud storage, which became too expensive, and the owner does not want to depend on a commercial third party for syncing.

The replacement gives every machine the same library and the same complete history, while each machine holds only the audio it needs. It is managed through an API, used by a command line first and a web app later.

## Principles set by the owner

- **The journal determines every change.** A machine's sample folder is built from the journal. The state of a disk never decides what was added, edited, moved or deleted.
- **No machine's loss may lose the history.** Every machine has all of it.
- **Each machine chooses which parts of the library it holds.** One machine with a large disk, backed up daily to a remote location, holds everything.
- **Files are managed with our own tools**, not the Finder.
- **Reuse existing technology** rather than inventing it. No database.

## Goals

- Add, edit, move and delete samples through one API.
- Inspect, undo and reapply any recorded change; rebuild the library as it was at an earlier point.
- Work offline and catch up later.
- Rebuild a lost machine from the others.

## Non-goals

- The web app itself. It gets its own design once the API is real. This design only makes sure it is possible.
- Public access. The owner may publish the library one day, so formats stay open and readable without this tool.
- Installed vendor libraries, Windows, and rewriting presets that store full paths.

## Anti-goals

- Silently losing or overwriting audio.
- Treating "not on this machine" as "deleted".
- Samples that are awkward to use: those a machine holds are ordinary, editable files.

## Approaches considered

1. **Git for the journal, rsync for audio (chosen by the owner).** Git holds one small text record per sample. Audio files are named by content hash and copied over SSH.
2. **git-annex for everything (chosen first, then dropped).** It worked on 19,000 files, but it treats the folder as the thing being managed, infers moves, and in the one setup tried took 161 seconds for a sync with nothing to do at 260,000 files.
3. **Git records with git-annex as the audio store.** Sound, but its copy tracking adds little when one backed-up machine keeps everything.
4. **Dolt for the journal.** Passed the same tests as git. Rejected as another program to install everywhere, and because the owner does not want a database.

## What the trials showed

Run on one Mac using a real library's list of 260,145 file names, with no audio and no network.

| Operation on git records | Result |
|---|---|
| Move a folder of 185,000 samples | 3.1 s |
| Send / receive that move | 5.2 s / 5.0 s |
| Check when nothing is new | under 0.1 s |
| Read every record | 2.0 s |
| Rename on one machine, edit on another | Merged correctly |
| Same sample edited on both | Flagged as a conflict |
| Undo a bad delete, keeping later work | Correct |
| History size | 54 MB |

Not tested: rsync, SSH, Linux, applying large changes to real folders, and anything with real audio at this scale.

## Design

### Parts

```
 CLI ─────────────────────┐
                          ├─► API ─► journal ─► this machine's sample folder
 Web app ─► local server ─┘            │
            (later)                    └─► audio store ◄── SSH ──► other machines
```

- **API:** a TypeScript library. Every operation goes through it. The CLI calls it directly; a later web app calls it through a small server that listens only on the local machine.
- **Journal:** a bare git repository, on every machine.
- **Audio store:** files named by SHA-256 of their content, never modified once written.
- **Sample folder:** ordinary files at their library paths, for the parts this machine holds.

The journal and store sit outside the sample folder. The store must be on the same disk as the folder so files can share disk blocks. That works on APFS, Btrfs and XFS. Elsewhere (ext4, HFS+), the parts a machine holds take twice their size, and `init` and `join` say so and ask first.

### The journal

One text record per sample, named by a permanent ID, holding its library path, content hash and size. Fields are spaced apart so that git can merge a rename on one machine with an edit on another.

Each change is one git commit made by the API. Its message states the action (add, edit, move, delete, undo, redo), the machine, and what it was applied to. The commit hash is the change's ID. A folder move is one change, though it rewrites many records.

History is never rewritten. The repository has no hooks, and nothing works on a checked-out copy of the records.

### Operations

| Command | What it does |
|---|---|
| `init` | Start a library from an existing folder |
| `join <machine>` | Connect another machine |
| `add`, `mv`, `rm` | Add, move or delete samples or folders |
| `record` | Record files that were edited or created in the folder |
| `hold`, `release` | Choose which library folders this machine holds |
| `sync` | Exchange history and audio, then update this folder |
| `status` | Unrecorded files, conflicts, missing audio, unreachable machines |
| `ls`, `find` | Browse and search the whole library, held here or not |
| `log`, `show` | History, by path, machine or date |
| `undo`, `redo` | Reverse or reapply a change, or part of one by path |
| `restore --at <change or time> --to <folder>` | Rebuild an earlier state elsewhere |
| `resolve` | Settle a conflict |
| `check` | Verify stored audio against its hashes, and this machine's setup |

`rm`, `mv`, `undo` and `redo` show what they will affect. Anything touching more than 100 samples asks first **(proposed)**.

If a sample has changed again since, `undo` leaves it alone, reports it and handles the rest. A time given to `restore` means the library as this machine had it then, since offline machines share no single timeline.

### The sample folder

The API updates the folder from the journal, and compares the two only to protect the owner's work:

| Found in the folder | What happens |
|---|---|
| A held file is missing | It is put back. It is never treated as a delete |
| A file was edited, for example by a DAW | Shown as unrecorded. Never overwritten. `record` makes it a change |
| A new file | Shown as unrecorded until `record` or `add` |
| A new file at a path the library already uses, held here or not | Refused, and the owner picks another name |

A small local file notes which change the folder reflects and the size and date of each file written, so edits can be spotted without rehashing everything. It can be rebuilt at any time and is not a source of truth.

Files still being written are not recorded. `.DS_Store` is ignored. Modification dates and Mac-only attributes are not kept. Links and file names containing line breaks are refused.

### Holding part of the library

Each machine's choice of folders is itself recorded in the journal. All machines can list, search, move, delete and undo any sample, whether or not they hold it.

`release` removes files from this machine only after confirming that the machine holding everything has verified copies. It is not a delete and does not affect the library.

### Syncing

Machines talk over SSH, and any two can sync. A connection in one direction is enough, because the connecting side both fetches and sends.

1. Send new audio, verified by hash on arrival under a temporary name.
2. Then send the history that refers to it, so a record never arrives anywhere before its audio has reached the machine that holds everything.
3. Fetch the others' history and merge it.
4. Fetch audio for the folders held here, then update the folder.

If the machine that holds everything is unreachable, others still exchange history. Audio that has not reached it is listed by `status` as not yet safe.

A machine's folder changes only when the owner runs `sync` or another command there.

### Conflicts

| Situation | Result |
|---|---|
| One sample edited on two machines | Both kept: one keeps the name, the other becomes a new sample beside it |
| Two different samples at the same path | One keeps the name, the other is renamed beside it |
| Two identical samples added at the same path | Treated as one |
| Edited on one machine, deleted on another | The edit is kept |
| Moved to two different places | One place is used |

Where one must win, a fixed rule based on the records' contents decides, so every machine reaches the same answer without comparing clocks. It is arbitrary, not a judgement. Every case is listed by `status`, nothing is discarded, and a conflict never blocks other samples.

Paths count as the same if they differ only by letter case or accent encoding, because macOS treats them so.

### Joining a machine that already has files

The first library is created with `init` on the machine with the most complete copy. `join` then matches the new machine's files against it by content:

- Content already in the library is recognised, even at a different path. The library's path is used.
- Content the library lacks is offered as additions.
- The same path with different content is handled as a conflict.

`join` shows this as a preview and changes nothing until confirmed. The existing folder is kept, untouched, until the owner removes it. Interrupting `join` is safe because the new folder is built separately.

### Safety

- Audio enters the store before the record that names it, so an interrupted operation can leave unused audio but not a record without audio.
- Stored audio is never deleted in this version, including old versions and deleted samples **(proposed)**, except copies removed by `release`.
- One operation at a time per machine, enforced with a lock.
- An operation is recorded entirely or not at all, and the folder can always be rebuilt from the journal.
- New work exists only on the machine that made it until `sync` completes.
- The backup of the machine that holds everything must include its journal and audio store. A restore from it is tested before the old copies are retired.
- SSH host keys are always verified. A new machine address is used only after the owner accepts it.

## Constraints

- TypeScript in this package, `@/` imports, interfaces first, composition, injected dependencies.
- No `any`, casts or `@ts-ignore`. Files under 500 lines.
- No fallbacks, and no mock data outside tests. Missing tools raise descriptive errors.
- No git hooks, in this repository or the journal.
- Git 2.38 or later, checked by `init` and `join`.
- Recent macOS ships a different rsync from Linux, so only options both support may be used, and Mac-to-Linux copying is tested.
- Existing classes keep working. New code sits beside them.

## Order of work

1. **One machine:** the API and CLI for the journal, store and folder.
2. **Several machines:** `join`, `sync`, `hold`, `release` and conflicts.
3. **Web app:** its own design, on the same API.

No real library is converted until phase 2 passes on copies.

## Tests that must pass

Phase 1: byte-for-byte undo and restore; missing files put back; unrecorded edits never overwritten; every operation interrupted at several points; disk full; operations at 260,000 records.

Phase 2, on at least two Macs and one Linux machine over real SSH: every conflict in both merge orders with a wrong clock; one-way and dropped connections; a long-absent machine returning; a wiped machine rebuilt from another; joining a drifted copy; case and accent differences; refusing to release audio the full machine lacks; restoring the full machine from its backup.

## Left to the builder

Module layout, record syntax, argument parsing, output format, how unfinished files are detected, and where the journal and store live by default.
