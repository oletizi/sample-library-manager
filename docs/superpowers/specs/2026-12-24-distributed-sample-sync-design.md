# Distributed sample library: design

Status: approved for phase 1 planning. Replaces the earlier git-annex design on this branch.

Items marked **(proposed)** are the author's calls, not something the owner has asked for.

## Intent

The owner keeps a sample library across several music workstations (macOS and Linux). It used to be synced through cloud storage, which became too expensive, and the owner does not want to depend on a commercial third party for syncing.

The replacement gives every machine the same library and the same complete history, while each machine holds only the audio it needs. It is managed through an API, used by a command line first and a web app later.

## Principles set by the owner

- **The journal determines every change.** A machine's sample folder is built from the journal. The state of a disk never decides what was added, edited, moved or deleted.
- **No machine's loss may lose the shared history.** Every machine has all of it. Work not yet synced exists only where it was made.
- **Each machine chooses which parts of the library it holds.** One machine with a large disk, backed up continuously to a remote location, holds everything.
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

Smaller tests settled some rules below:

- A conflict copy whose record had been removed came back, with no warning, after merging with a machine that had made the same copy. Marking the record deleted instead made git flag it.
- Of twelve machines pushing at once to one shared branch, one succeeded. With a separate ref for each, all twelve did.
- In a real library of about 19,000 files, 1,137 distinct contents appear at more than one path (2,296 files). Identical audio at two paths is normal.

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

The journal and store sit outside the sample folder. The store must be on the same disk as the folder so files can share disk blocks. `init` and `join` test for this directly. Where it is missing (ext4 and HFS+, for example), the owner chooses **(proposed)**:

- **Linked:** files in the sample folder are hard links to the store, so nothing is duplicated. They are read-only, because editing a hard link in place would change the stored original and every other use of it. `edit <path>` replaces one with a separate, writable copy.
- **Copied:** every file is separate and editable, and the parts held take twice their size.

**Identical audio is stored once.** The store keeps one file per distinct content, however many samples use it. Each sample is still separate, with its own path and history. Where the disk supports block sharing, the files in the sample folder share the store's data too, so ten copies of a kick take the space of one. Editing one of them changes only that file, and only the changed parts take new space. Where block sharing is missing, linked folders also store it once; copied folders do not.

### The journal

One text record per sample, named by a permanent ID, holding its library path, content hash, size and whether it is deleted. "Sample" here means any file in the library: presets, instruments and `meta.json` files are included.

- **Deleting marks the record; it does not remove it.** Otherwise a merge can bring it back.
- **Records are strict.** The format has a version and one exact way to write each record. Malformed records and unknown versions are refused.
- **Paths are safe.** They are relative, stored in one Unicode form (NFC), and cannot contain `..`, line breaks, or lead outside the folder through a link. No name in them is longer than 255 bytes, counted with accents taken apart. A file and a folder cannot share a path.

Each change is one git commit made by the API. Its message states the action (one of eleven: init, add, edit, move, delete, undo, redo, merge, resolve, hold, release), the machine, and what it was applied to. Each action has exactly its own fields: a move says what was moved where, an undo or redo names the change it acts on, a merge the other machine, a resolve what it settled. The commit hash is the change's ID. These details are structured, so undo and `log` never have to parse prose. A folder move is one change, though it rewrites many records.

History is never rewritten. The repository has no hooks, and nothing works on a checked-out copy of the records.

### Operations

| Command | What it does |
|---|---|
| `init` | Start a library from an existing folder |
| `join <machine> --to <folder>` | Make this machine a member of a library that another one has, in a new folder |
| `import <folder>` | Compare an older copy of the samples with the library, and take in what it lacks |
| `connect`, `disconnect` | Remember another machine that has the library, or forget it |
| `machine` | Show this machine's name and role; `--archive` marks it as the one that keeps everything |
| `add`, `mv`, `rm` | Add, move or delete samples or folders |
| `record` | Record files that were edited or created in the folder |
| `edit <path>` | In a linked folder, make one sample separate and writable |
| `hold`, `release` | Choose which library folders this machine holds |
| `sync` | Exchange history and audio, then update this folder |
| `status` | Unrecorded files, conflicts, missing audio, unreachable machines |
| `ls`, `find` | Browse and search the whole library, held here or not |
| `log`, `show` | History, by path, machine or date |
| `undo`, `redo` | Reverse a change or reapply an undone one, whole or by path |
| `restore --at <change> --to <folder>` | Rebuild an earlier state elsewhere |
| `resolve` | Settle a conflict |
| `check` | Verify stored audio against its hashes, and this machine's setup |

`rm`, `mv`, `undo` and `redo` show what they will affect. Anything touching more than 100 samples asks first **(proposed)**.

`undo` works field by field: undoing a rename does not disturb a later edit to the same sample. A field that has changed again since is left alone and reported, and the rest is handled. Paths given to `undo` refer to where samples were in that change. Every undo and redo names the change it acts on. Merges cannot be undone. Neither can `resolve`: it accepts the library as it is shown, so it alters no sample and there is nothing to reverse. The other destination or name stays in the history, and can still be chosen with `mv`. In place of undo, `resolve` lists every conflict it will settle, asks first if there is more than one, and the change keeps that list, so `log` and `show` tell later what was settled.

`hold` and `release` are not undone with `undo` either. Each is reversed by typing the other, and `undo` says so.

`restore` takes a change, not a time, because offline machines share no single timeline. `log` finds the change by date. If any audio is unavailable, `restore` lists it and reports failure.

### The sample folder

The API updates the folder from the journal, and compares the two only to protect the owner's work:

| Found in the folder | What happens |
|---|---|
| A held file is missing | It is put back. It is never treated as a delete |
| A file was edited, for example by a DAW | Shown as unrecorded. Never overwritten. `record` makes it a change |
| A new file | Shown as unrecorded until `record` or `add` |
| A new file at a path the library already uses, held here or not | Refused, and the owner picks another name; then the library's sample is put there, if it is held here |
| A file or folder that cannot be read | Left as it is and shown by `status`. Its samples wait, and cannot be deleted or replaced. Everything else goes on |
| A path that is too long for this machine's disk | The sample stays in the library and waits here; `status` says so |

Each machine keeps a local note of what it wrote: the sample, the content hash, and the file's size and date. The hash matters most, because it says **which version an edit started from**:

- If the library still has that version, `record` makes a normal edit.
- If the sample has changed since, both versions are kept: `record` makes the edit a separate sample beside it, named "(edited copy)". This is not a conflict, so `status` does not list it as one.
- If the note is lost, files are rehashed. Content matching a known version of that sample is trusted; anything else is treated as a possible edit and protected.

Size and date only speed up `status`. Before any file is replaced or removed it is moved aside and rehashed, and if it is not what was expected it is kept and reported. A program holding a file open can still write to it during that step, so the owner should not sync over files an application is saving.

Files still being written are not recorded. Modification dates and Mac-only attributes are not kept. Links and file names containing line breaks are refused.

Metadata that other programs and systems leave beside samples is no part of the library. One list in the program names it, by file or folder name alone and in any letter case: `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `*.asd`, `*.db-conch`, `.metadata`, `*.reapeaks`, `*.pkf`, `*.sfk`, and the folders `Ableton Project Info`, `Ableton Folder Info` and `PAResources` with everything in them. Presets, kits, racks, clips, sets, documents and pictures are taken in.

- Skipped files are not read, recorded or synced, and stay on the disk unchanged. A folder that holds one stays when its last sample leaves; only `.DS_Store` goes with an emptied folder.
- `init`, `add`, `record` and `import` say how many were skipped, without `.DS_Store`. Naming one outright, or moving a sample to such a name, is refused, unless what is moved is on the list already.
- A skipped folder that cannot be read is not in that number. It is named beside it, also where `import` says how the older copy stands, since what is in it is not known.
- The list is no part of the format. A path that the journal has as a sample is followed whatever its name, and a history with such a name is accepted.
- A sample never takes the place of a skipped file that is no sample: that is the owner's, as any unrecorded file. It cannot be recorded under another name, so `status` says to move it elsewhere; the next sync or change then puts the sample there.

### Holding part of the library

Each machine's choice of folders is itself recorded in the journal. All machines can list, search, move and delete any sample, whether or not they hold it. `undo` and `redo` work for any sample too, if every content that they bring back is in this machine's store or an archive, a machine marked to hold everything, said at the last sync that it has it. If the sample belongs here, its file then comes with the next `sync`. Otherwise the change is refused, and nothing is recorded.

The choice is a list of rules. Each names a folder, or the whole library, and says whether it is held. For a sample, the rule with the longest folder above it counts. A machine without rules holds everything. Rules are for folders only: naming a single sample is refused, with its folder as the advice.

An archive has no rules, as it holds everything. `hold` and `release` are refused on an archive, and `machine --archive` is refused while the machine has rules, or choices of folders that stand side by side (see below).

What the rules mean for samples and folders:

- New samples in a held folder are held.
- A sample moved from a held folder to a place that is not held leaves this machine; one moved the other way arrives.
- Rules follow moved folders, so a held folder stays held under its new name, and a released one released. `mv` does not rewrite the rules of any machine. They are followed when they are read, through the moves that their machine had not seen when it wrote them: those made with `mv`, and their `undo` and `redo` as a whole. Moves made by an `import`, and an `undo` or `redo` with a path, are not followed.
- When in doubt, more is held and not less. If two machines moved a held folder to two places, both are held. If it was a released folder, it stays released at one of them and is held at the other, even if all its samples ended there.
- A released folder keeps its rule when another one takes its old name. If that new folder is moved in its turn, it does not take the rule along.
- One folder has one rule. If a released folder ends at a folder that has samples of its own, those are released too, unless a rule that holds ends there as well. This happens if two machines work at the same time, through the API, or on one machine: a folder is deleted, a released one is moved to its place, and the deletion is undone. Nothing leaves the library, and `hold` brings the files back.
- A machine that is put back from a backup can choose folders again before it hears of what it had chosen after that backup. Then no choice came after the other, and both stand side by side. A sample is held if any of them holds it, each followed through the moves made since it was written. That is the same on every machine and in whatever order histories are merged. `sync` and `status` tell it on the machine concerned, with the folders that are held now. Its next `hold` or `release` starts from that and ends it. In the journal the file of the machine has the rules of the change with the highest ID, which says nothing about what is held.
- Folders exist only through the samples in them, so empty folders are not kept.

`release` removes files from this machine, never from the library. It is refused if there are unrecorded edits below the folder. Otherwise it works at once, also without a network, and frees the space later: the files leave the sample folder, and the stored audio stays until a `sync` reaches an archive that confirms it. The archive reads its copy and checks the hash in that same `sync`; what it confirmed earlier is not enough. If an archive that is asked turns out to use the same store folder as this machine, that `sync` removes nothing, whatever other archives confirm, and says so. The audio of a sample that was moved to a place that is not held goes in the same way. `status` tells how much is waiting to go. Audio is kept while any other held sample uses it.

A machine passes on only the audio of what it holds. So audio that is made on a machine reaches the full machine only if that machine syncs with it itself, or through others that hold those folders. `status` tells of which samples no archive is known to have the audio, and for which of them a sync from here cannot help, as the audio is not here.

The remote backup runs continuously, so newly archived audio is protected only by that machine for a short time. The owner accepts this.

### Syncing

Machines talk over SSH, and any two can sync. A connection in one direction is enough, because the connecting side both fetches and sends. History travels by git, and audio by rsync.

Each machine moves only its own head of the journal. Each machine has a permanent ID, and a wiped machine that rejoins gets a new one. Others deliver history to an inbox, where the receiving machine checks it before it keeps it under the sender's ID. Nothing is ever force-pushed. The head moves only if it is still where the operation found it; otherwise the operation starts again from the new head. Delivering history therefore cannot disturb work in progress.

`sync` does this:

1. Send the full machine any audio it lacks and this machine has, including old versions and audio that came from others. Audio is verified by hash on arrival, under a temporary name.
2. Fetch the others' history, and the audio for the folders held here, and merge. The full machine fetches every version in the merged history, also of deleted samples, so it does not matter which machine connects. Then update the folder. An old file stays until its replacement has arrived and been verified.
3. Send the others the audio they need, then the merged history.
4. Ask the full machine to confirm the audio that is not wanted here any more, and remove from this machine's store what it confirms.

Audio counts as delivered only once the receiving machine has confirmed that it is stored and verified. If anything asked of a machine was not done, `sync` goes on with the others and ends with an error code. It does so too if no other machine is connected, as nothing is sent then. It says how many new or edited files are not recorded and so were not sent; that is no error.

The full machine is marked as such on that machine, and the others learn it when they sync. If it is unreachable, history is still exchanged, so a record can arrive before its audio. `status` therefore tells these apart:

| State | Meaning |
|---|---|
| Local only | Not yet synced to any machine |
| Not archived | Shared, but the full machine has not verified the audio |
| Archived | The full machine has verified the audio |
| Not held | Archived, not wanted here, and not in this machine's store any more, or there only because a sample that is held has, or had, the same audio |
| Leaving | Not wanted here and needed by nothing here, but still in the store, as no archive has confirmed it since |
| Missing | There is no sound copy of the audio here, and no machine that was reached could give one whole. If it came damaged, the next sync fetches it anew |

The tool cannot see the remote backup, so it never claims that something is backed up. A machine has another's changes only once its own head includes them, and `sync` reports "delivered" and "applied" separately.

A machine's folder changes only when the owner runs `sync` or another command there.

### Conflicts

| Situation | Result |
|---|---|
| One sample edited on two machines | Both kept: one keeps the name, the other becomes a new sample beside it |
| Two different samples at the same path | One keeps the name, the other is renamed beside it |
| Two identical samples added at the same path | Treated as one; the other record points to it |
| Edited, or settled with `resolve`, on one machine, deleted on another | The sample is kept, with the edit if there was one |
| Moved to two different places | One place is used |

Git's history tells which changes each side has made, and our own rules settle them field by field. After each merge the whole library is checked for clashing paths, which git cannot see.

The library shown is worked out only from the writes that no later change has replaced, so machines with the same changes show the same library **(proposed, tried in a simulation of 18,000 random histories with 3 to 5 machines)**. The competing writes are kept in the journal beside the records until an ordinary change settles them. A change settles the conflicts it touches as they were shown, so nothing else moves or vanishes because of it.

These must hold however many machines merge, in whatever order:

- All machines reach the same library, though their merge commits may differ.
- Winners, and the names and IDs of conflict copies, are worked out only from the conflicting records, never from clocks or chance. Two machines settling the same conflict produce the same copy, not two.
- A settled conflict stays settled unless there is a genuinely new edit.
- The losing choice, such as the other destination of a move, is kept in the conflict's record.

Which one wins is arbitrary, not a judgement. Every case is listed by `status`, nothing is discarded, and a conflict never blocks other samples.

Paths count as the same if they differ only by letter case or accent encoding, because macOS treats them so.

### Joining a machine that already has files

The first library is created with `init` on the machine with the most complete copy. Any other machine then takes two steps **(proposed)**:

1. `join` makes it a member, with an ID of its own and a new sample folder. It writes nothing to the shared history. Audio that an older copy on that machine already has can be taken from there instead of being sent. An interrupted join is run again and goes on.
2. `import` compares an older copy with the library by content, and adds what the library lacks:

- **Same path, same content:** already in the library.
- **Same path, an earlier version of that sample:** already in the library's history. Nothing is recorded.
- **Same path, other content:** both are kept. The file is added beside the sample, named "(other version)". The two share no history, so `status` does not list this as a conflict. Importing again does not add it twice.
- **Same content, different path:** the owner chooses, folder by folder, between "this was moved", "this is another copy" and "leave it as the library has it". So too for content that the library has only in its past. Samples that have changed places are two moves. Nothing is collapsed silently.
- **New content:** added.

`import` shows this as a preview and changes nothing until confirmed. All of it is one change, which `undo` reverses. The older copy is only read. Metadata of other programs in it is not taken in; the closing statement gives the number of such files, and then speaks of every other file.

The journal can know audio that this machine does not have. `import` therefore also stores every sound in the older copy that is not in this machine's store, even where it records nothing. Before the owner retires the copy, `import --dry-run` reads all of it again and tells whether this machine's store has a verified copy of every file's content, and separately how much of that the full machine has not confirmed yet.

A machine whose history the others refuse, or that was wiped, joins again in the same way.

### Safety

- Audio enters the store before the record that names it, so an interrupted operation can leave unused audio but not a record without audio. `undo` and `redo` may also bring back audio that is not here, but only what an archive said at the last sync that it has.
- Stored audio is never deleted in this version, including old versions and deleted samples **(proposed)**, with one exception: audio that is not wanted on this machine, after `release` or a move. A `sync` deletes this machine's copy, and only if an archive has read its own in that same `sync` and the hash was right.
- One operation at a time per machine, enforced with a lock.
- Each operation goes in order: store and verify audio, flush it to disk, record the change, update the folder. A change is recorded entirely or not at all. If updating the folder is interrupted, the change stands, `status` shows it as pending, and the next command finishes it.
- Files in the folder never share storage with the store in a way that lets an edit reach it. Block sharing is allowed. Hard links are allowed only in linked, read-only folders.
- The backup of the machine that holds everything must include its audio store. If that machine is restored from an older backup, it gets the current history from the others, asks them for audio it lacks, and lists anything still missing. That recovery is tested before the old copies are retired. The backup service keeps deleted files for a limited time (30 days by default), so `check` should run on that machine at least monthly, to notice damaged or missing audio while the backup still has it.
- SSH host keys are always verified. A new machine address is used only after the owner accepts it.

## Constraints

- TypeScript in this package, `@/` imports, interfaces first, composition, injected dependencies.
- No `any`, casts or `@ts-ignore`. Files under 500 lines.
- No fallbacks, and no mock data outside tests. Missing tools raise descriptive errors.
- No git hooks, in this repository or the journal.
- Git 2.38 or later, checked by `init` and `join`.
- Recent macOS ships a different rsync from Linux, so only options both support may be used, and Mac-to-Linux copying is tested. They also differ when a listed file is missing at the sender: both exit with 23, but Apple's rsync then leaves out all files that sort after the missing one. So only files that the sender is known to have are listed.
- Block sharing on macOS uses the system's own `cp -c`. In a test with Node 22, `copyFile` silently made full copies there. Because a method can fall back without saying so, tests and `check` measure the space used. The cost of doing this for very many files must be measured in phase 1.
- Existing classes keep working. New code sits beside them.

## Order of work

1. **One machine:** the API and CLI for the journal, store and folder.
2. **Several machines:** `join`, `sync`, `hold`, `release`, linked folders with `edit`, and conflicts.
3. **Web app:** its own design, on the same API.

No real library is converted until phase 2 passes on copies.

## Tests that must pass

Phase 1:

- Undo and restore are byte for byte, and undoing a rename keeps a later edit.
- An edit that leaves size and date unchanged is caught by `check`, and before anything overwrites it. Edits survive losing the local note.
- Missing files are put back, and unrecorded edits are never overwritten.
- Every operation is interrupted at each step and then finished; disk full.
- `status`, listing, and updating a real folder are timed separately at 260,000 samples.

Phase 2, on at least two Macs and one Linux machine over real SSH:

- Generated tests with three or more simulated machines making random changes and merging in random orders, including repeated merges and long-absent machines. All must end with the same library and no duplicate conflict copies.
- An edit made from an old version, against a newer one arriving.
- Versions created and replaced while offline still reach the full machine.
- The full machine unreachable, then back; then restored from an older backup.
- Simultaneous syncs, and one-way and dropped connections.
- Joining a drifted copy with moved, duplicated and conflicting files, interrupted and repeated.
- Linked folders on ext4: edits in place refused, `edit` separates one file, the store never changes.
- Case and accent differences; release refused when there are unrecorded edits; stored audio kept until an archive confirms it; a wiped machine rebuilt from another.

## Left to the builder

Module layout, exact record syntax, the merge algorithm (within the rules above), argument parsing, output format, how unfinished files are detected, and where the journal and store live by default.
