# Distributed sample library sync: design

Status: draft, awaiting approval.

Items marked **(proposed)** are the author's calls, not something the owner has asked for. They are open to correction.

## Intent

The owner keeps a sample library on several music workstations (macOS and Linux). It used to be kept in sync with `aws s3 sync`. Cloud storage became too expensive, and the owner does not want to depend on a commercial third party.

The replacement keeps every workstation's library the same, using only hardware the owner has. It records every change in a history that can be audited, rolled back and replayed. No single machine may be essential: losing any one of them must lose neither the library nor its history.

## Goals

- An add, edit, move or delete on one workstation reaches the others.
- Every workstation holds the complete history and, by default, all the audio.
- Workstations work offline and catch up later.
- Any recorded change can be inspected, undone, or applied again.
- A lost workstation can be rebuilt from any other.

## Non-goals

- Public access to the library. The owner may publish it one day, so the stored format must be open and documented, but nothing public is built now.
- Windows support.
- Rewriting presets or DAW projects that store full paths to samples.
- A graphical interface.

## Anti-goals

- Depending on a hosted service or a required central server.
- Silently losing or overwriting audio, including when two machines disagree.
- Making samples awkward to use: they stay ordinary, editable files in ordinary folders.

## Approaches considered

1. **Build on git-annex (chosen by the owner).** Git holds the history on every machine; git-annex identifies audio by hash and moves it directly between machines. It already handles merging, offline work and minimum copy counts. The cost is an external dependency and some quirks, listed below.
2. **Write our own replication in TypeScript**, possibly on Hypercore. Full control, but we would own the bugs that lose data.
3. **Syncthing plus our own journal.** Smooth live sync, but changes land before the journal sees them, so the history cannot be reliably replayed.

BitTorrent and IPFS were also considered. They move files but do not provide a shared history.

## What the trial showed

A throwaway trial ran git-annex 10.20261215 on macOS (APFS) with a copy of a real library: about 18 GB and 19,000 files. Three simulated workstations on one Mac synced a subset of roughly 100 MB.

| Finding | Consequence for the design |
|---|---|
| Changes, offline catch-up, undo, and rebuilding a wiped machine all worked | git-annex is a sound base |
| Two machines editing one file leaves both, named `name.variant-xxxx.wav` | Conflicts must be reported, never resolved silently |
| The default setup doubled disk use (17.8 GB extra) | Block sharing is required, see Storage |
| With GNU `cp` first on `PATH`, extra disk was about 0.4 GB | The tool runs git-annex with GNU `cp` on macOS |
| GNU `cp` cannot share blocks for files carrying the macOS quarantine flag (518 files) | Accept the small cost; do not alter the owner's file attributes |
| `annex.thin` lost the old version of a file edited in place | Never enable `annex.thin` |
| `git annex add` with 4 jobs failed on duplicate files 3 times out of 3; with 1 job, never | Always add with one job |
| git-annex installs git hooks; everything tested worked after removing them | Remove them, see Hooks |
| Without hooks, files changed by a merge or a revert hold placeholder text until `git annex smudge --update` runs | The tool does this after every merge and undo |
| Plain `git annex sync --content` does not fetch old versions; adding `--all` does | Always sync with `--all` |
| An interrupted join, simply retried, once reported success with one of two conflicting versions gone from the folder (still in history) | Joins are built in a staging copy; interrupted merges are rolled back before a retry |
| Three machines merging the same conflict in opposite orders, one with a wrong clock, chose identical file names | Conflict names must come from content, never from clocks |
| git-annex refused to add a file that was still being written | Useful, but a paused recording still needs our own check |
| A folder moved elsewhere can leave an empty shell holding only `.DS_Store` | Clean these up after sync |

The later rows come from small synthetic libraries on one Mac.

Not tested: real networks, SSH, Linux, disk-full, power loss, joining large drifted libraries, and names that differ only by case or accent encoding.

## Design

### Shape

A command-line tool in this package wraps git-annex. The owner never needs to type a git command. Each library is a git-annex repository in the existing library folder, whose location and name may differ on each machine.

Commands **(proposed)**, under a `sample-library` executable:

| Command | What it does |
|---|---|
| `init` | Turn an existing folder into a synced library |
| `join <peer>` | Connect this machine's library to another machine's |
| `sync` | Record local changes, then exchange changes and audio with every reachable peer |
| `watch` | Run `sync` automatically in the background |
| `status` | Local changes, unreachable peers, unresolved conflicts, files short of copies |
| `log` | History, filtered by path, machine or date |
| `undo <change>` | Reverse a recorded change, as a new change |
| `redo <change>` | Apply a recorded change again |
| `restore --at <when> --to <folder>` | Rebuild the library as it was, in a separate folder |
| `resolve <file>` | Settle a conflict by keeping either version or both |
| `check` | Verify audio checksums and this machine's setup |

`undo`, `redo` and `restore` are how "rollback" and "replay" are interpreted **(proposed)**. History is only ever added to, never rewritten.

A change is everything one `sync` recorded on one machine. `undo` and `redo` also accept a path, so a deleted folder can be brought back without reversing unrelated work recorded with it **(proposed)**. If a file has changed again since, `undo` leaves that file alone, reports it, and handles the rest **(proposed)**.

- Every change has a permanent ID, shown by `log`. Merges are not changes and cannot be undone directly.
- `undo` and `redo` list what they will do and ask before doing it. The result is recorded as one change, or not at all.
- `restore --at` takes a change ID, or a time. Machines working offline have no single shared timeline, so a time means the library as this machine had it then.
- If old audio cannot be found on any reachable machine, `undo` and `restore` name the missing files and stop before changing anything.

`sync` reports success only when every machine was reached and all audio arrived. Unreachable machines, missing audio and open conflicts each have their own exit code.

### Peers

Peers talk over SSH. Any network that lets the machines reach each other by SSH will do. All peers are equal; an always-on machine is useful but never required. An unreachable peer is reported and skipped, and catches up later.

The list of machines and their addresses is shared through the library, so a machine that joins through one peer then syncs directly with all of them **(proposed)**. No peer becomes a hub. A connection in either direction is enough for two machines to exchange changes both ways, because the connecting side both fetches and sends. The other side's folder updates the next time the tool runs there.

Machines are identified by their git-annex ID, not their address, so an address can change. The shared list only suggests addresses. Access still depends on each machine's own SSH keys, host keys are always verified, and a new or changed address is used only after the owner accepts it on that machine.

### When changes appear

A workstation's sample folder changes only when the owner runs `sync` on that machine. History and audio may arrive earlier, sent by another machine, but they wait out of sight until then, so nothing moves under an open session. The owner can turn on `watch` per machine for automatic updates; it is off by default.

### Conflicts

When two machines change the same file, both versions are kept. One keeps the original name, so presets and projects still find a file there, and the others sit beside it with a short content code in their names **(proposed)**. The choice follows a fixed rule based only on the files' contents, so every machine makes the same one without comparing clocks. It is arbitrary, not a judgement of which version is better. This replaces git-annex's default of renaming every version. `status` lists conflicts, and `resolve <file>` settles one by keeping either version or both, and is recorded and synced like any other change. One conflict never blocks other files from syncing.

### First merge of existing copies

The old sync never propagated deletes, so existing copies have probably drifted. `join` therefore combines them:

- Files on either machine end up on both.
- Identical files are matched by content.
- If the same path holds different content, both versions are kept and reported as a conflict.
- Nothing is deleted. Samples deleted on one machine long ago may reappear, and the owner tidies up afterwards.
- Files renamed on one machine appear under both names, because the copies share no history.

`join` works in stages so that an interruption cannot damage either library:

1. Record everything in the local library, so nothing depends on the join succeeding.
2. Build the combined library in a staging copy beside it. Block sharing makes this cheap.
3. Show what would be added and what conflicts, compared by path and content, and ask for confirmation. Stopping here is a dry run.
4. Swap the staging copy into place, then send the result to the other machines. The previous folder is kept until the owner removes it.

An interrupted join throws away the staging copy and starts again. In a small trial this left both libraries untouched at all eight interruption points tried, and each retry completed. If the local library changes while the join is being built, the swap is refused.

It is proved on copies of real drifted libraries before it touches the originals.

### Safety

- **Minimum copies: 2.** This is git-annex's `numcopies`: audio may be discarded only if two copies remain, so two other machines must be confirmed to hold it. It limits discarding; it does not promise that new audio already has two copies.
- **Each machine fetches all audio, current and old.** Until a sync completes, new work exists only where it was made, and losing that machine loses it. `status` lists audio with fewer than two copies.
- **Old audio is kept indefinitely (proposed).** Nothing is pruned automatically. git-annex itself refuses to discard under-copied audio unless forced; `check` finds any recorded audio, current or old, that is missing. A pruning command can be added when disk space calls for it.
- **Large deletes pause (proposed).** If local changes would delete more than 100 files or 5% of the library, whichever is smaller, `sync` stops until the owner confirms. `watch` never confirms on its own. The confirmation is recorded with the change, so other machines accept it without asking again; an incoming large delete without one also pauses. A file whose content still exists elsewhere in the library counts as moved, not deleted.
- **Files still being written are left for the next sync (proposed)**, so an unfinished recording is not sent out.
- **One operation at a time.** `sync`, `watch`, `undo`, `redo`, `join` and `resolve` take a lock on the library.
- **Interrupted work is repaired first.** Local changes are recorded before a merge begins. If the tool finds a half-finished merge, it returns to that recorded state before trying again.
- **Files are edited in place safely.** Libraries use git-annex's unlocked mode, so samples are ordinary writable files, separate from the stored copy. If a file has unrecorded edits, an incoming change never overwrites it.
- **Name clashes are refused.** macOS treats `Kick.wav` and `kick.wav` as one file and Linux does not. The clashing files are held back and reported as an error while everything else syncs; neither is allowed to hide the other. Accented names must survive the round trip between platforms.

### Storage

The filesystem should support block sharing: APFS on macOS, Btrfs or XFS on Linux. `init` and `join` test for it by sharing a real file and measuring, not by filesystem name. Where it is missing (ext4, for example), they stop and explain that the library will take twice the space, and continue only if the owner explicitly accepts.

### What is synced

Everything in the library folder, not just audio: presets, instruments and `meta.json` files belong with the samples. `.DS_Store` is ignored.

File contents, names and folders are synced. Modification dates, Finder tags and other Mac-only attributes are not **(proposed)**. A read-only check of the owner's library found no resource forks, Finder tags or case clashes. `init` stops if it finds resource forks, because syncing would lose that data. It also stops at folders containing their own `.git`, whose contents git would not record, and at links pointing outside the library.

### Hooks

The owner's rules forbid git hooks. `init` and `join` remove those git-annex installs, and the tool does their work explicitly: refreshing files after every merge, undo, redo, resolve and restore. `check` reports an error if they come back.

### Change to existing code

`FilesystemDataSource.loadNode` in `src/LibraryFactory.ts` walks every subfolder. In a synced library it would descend into `.git` and list stored audio as duplicate samples. It must skip `.git`, and nothing else about it changes.

## The machines

Five workstations take part. Three have been checked: two Macs whose system disks use APFS, and one Linux machine on ext4. The other two could not be reached yet, so their details must be confirmed before they join.

- On ext4 the library takes about twice its size. The Linux machine has ample room, so this is acceptable there.
- One Mac also has external drives in the older HFS+ format, which cannot share blocks. Its synced library should live on an APFS drive.
- The three checked machines are enough for the phase 2 tests.

Only the owner's own sample library folder is synced **(proposed)**. Installed vendor libraries (Kontakt, drum instruments and the like) stay out: they are far larger, have their own installers, and would not fit on every machine.

## Constraints on the code

- TypeScript, in this package, with `@/` imports.
- Interfaces first, composition over inheritance, dependencies passed to constructors.
- No `any`, casts or `@ts-ignore`.
- Files under 500 lines.
- Missing tools or failed steps raise descriptive errors. No fallbacks, and no mock data outside tests.
- Integration tests run real git-annex on temporary libraries, on macOS and Linux.
- No git hooks in this repository either.

## Tests that must pass

Phase 1: edits and deletes restored byte for byte; restore with audio missing; interrupted `init` and `undo`; disk full; every operation with hooks removed; duplicate samples not listed from `.git`.

Phase 2, using three machines and real SSH, with at least one Mac and one Linux machine:

- Each machine in turn is wiped and rebuilt from each of the others.
- One-way connections, disconnections, and simultaneous syncs.
- Three-way conflicts in different merge orders with a wrong clock; a long-absent machine returning.
- Joining drifted copies, compared by path and content hash; interrupted joins and merges; case and accent clashes.
- Disk use after import, edit, undo and sync on each filesystem in use.

Phase 3: a recording in progress, a manual `sync` during `watch`, and `watch` killed mid-operation.

## Order of work

1. **Local history:** `init`, `status`, `log`, `undo`, `redo`, `restore`, `check`, and the `.git` fix.
2. **Sync:** `join` and `sync`, proved on copies between a real Mac and a real Linux machine.
3. **Automatic sync:** `watch`.

Each phase is useful alone. The owner's real library is not converted until phase 2 has passed on copies.

## Success looks like

- A change on one workstation appears on another after one `sync` on each, or with no commands where `watch` is on.
- A folder deleted by mistake comes back with one `undo`, and reaches the other machines at their next `sync`.
- Any one machine can be wiped and rebuilt from another with files and history intact.

## Left to the builder

Internal module layout, argument parsing, output format, how `watch` detects changes and runs in the background on each platform, how unfinished files are detected, and how test environments obtain git-annex.
