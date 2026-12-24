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
| After `git revert` without hooks, files must be refreshed with `git annex smudge --update` | The tool does this after every undo |
| A folder moved elsewhere can leave an empty shell holding only `.DS_Store` | Clean these up after sync |

Not tested: real networks, SSH, Linux, merging libraries that have already drifted apart, and names that differ only by case or accent encoding.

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
| `check` | Verify audio checksums and this machine's setup |

`undo`, `redo` and `restore` are how "rollback" and "replay" are interpreted **(proposed)**. History is only ever added to, never rewritten.

A change is everything one `sync` recorded on one machine. `undo` and `redo` also accept a path, so a deleted folder can be brought back without reversing unrelated work recorded with it **(proposed)**. If a file has changed again since, `undo` leaves that file alone, reports it, and handles the rest **(proposed)**.

### Peers

Peers talk over SSH. Any network that lets the machines reach each other by SSH will do. All peers are equal; an always-on machine is useful but never required. An unreachable peer is reported and skipped, and catches up later.

The list of machines and their addresses is shared through the library, so a machine that joins through one peer then syncs directly with all of them **(proposed)**. No peer becomes a hub. A connection in either direction is enough for two machines to exchange changes both ways.

### Conflicts

When two machines change the same file, both versions are kept. The most recently recorded one keeps the original name, so presets and projects still find a file there, and the other sits beside it with the machine's name added **(proposed)**. This replaces git-annex's default of renaming both. `status` lists conflicts, and `resolve <file>` settles one by keeping either version or both. One conflict never blocks other files from syncing.

### First merge of existing copies

The old sync never propagated deletes, so existing copies have probably drifted. `join` therefore combines them:

- Files on either machine end up on both.
- Identical files are matched by content.
- If the same path holds different content, both versions are kept and reported as a conflict.
- Nothing is deleted. Samples deleted on one machine long ago may reappear, and the owner tidies up afterwards.
- `join` shows a summary and asks for confirmation before changing anything.

This is untested and is the riskiest step, so it is proved on copies before it touches a real library.

### Safety

- **Minimum copies: 2.** No machine may discard audio unless two others are confirmed to hold it.
- **Old audio is kept indefinitely (proposed).** Nothing is pruned automatically. A pruning command can be added when disk space calls for it.
- **Large deletes pause (proposed).** If local changes would delete more than 100 files or 5% of the library, whichever is smaller, `sync` stops until the owner confirms. `watch` never confirms on its own. Moves do not count as deletes.
- **Files still being written are left for the next sync (proposed)**, so an unfinished recording is not sent out.
- **Name clashes are refused.** macOS treats `Kick.wav` and `kick.wav` as one file and Linux does not. The clashing files are held back and reported as an error while everything else syncs; neither is allowed to hide the other. Accented names must survive the round trip between platforms.

### Storage

The filesystem should support block sharing: APFS on macOS, Btrfs or XFS on Linux. `init` and `join` test for this. Where it is missing (ext4, for example), they stop and explain that the library will take twice the space, and continue only if the owner explicitly accepts.

### What is synced

Everything in the library folder, not just audio: presets, instruments and `meta.json` files belong with the samples. `.DS_Store` is ignored.

File contents, names and folders are synced. Modification dates, Finder tags and other Mac-only attributes are not **(proposed)**. A read-only check of the owner's library found no resource forks, Finder tags or case clashes. `init` stops if it finds resource forks, because syncing would lose that data.

### Hooks

The owner's rules forbid git hooks. `init` and `join` remove those git-annex installs, and the tool does their work explicitly. `check` reports an error if they come back.

### Change to existing code

`FilesystemDataSource.loadNode` in `src/LibraryFactory.ts` walks every subfolder. In a synced library it would descend into `.git` and list stored audio as duplicate samples. It must skip `.git`.

## Constraints on the code

- TypeScript, in this package, with `@/` imports.
- Interfaces first, composition over inheritance, dependencies passed to constructors.
- No `any`, casts or `@ts-ignore`.
- Files under 500 lines.
- Missing tools or failed steps raise descriptive errors. No fallbacks, and no mock data outside tests.
- Integration tests run real git-annex on temporary libraries, on macOS and Linux.
- No git hooks in this repository either.

## Order of work

1. **Local history:** `init`, `status`, `log`, `undo`, `redo`, `restore`, `check`, and the `.git` fix.
2. **Sync:** `join` and `sync`, proved on copies between a real Mac and a real Linux machine.
3. **Automatic sync:** `watch`.

Each phase is useful alone. The owner's real library is not converted until phase 2 has passed on copies.

## Success looks like

- A change on any workstation reaches the others with one command, and later with none.
- A folder deleted by mistake comes back on every machine with one command.
- Any one machine can be wiped and rebuilt from another with files and history intact.

## Open questions for the owner

- Which machines take part, with their operating systems and filesystems? With only two, the minimum-copies rule means neither could ever discard audio.
- Should incoming changes appear in a workstation's folder automatically, or only when the owner says so on that machine?

## Left to the builder

Internal module layout, argument parsing, output format, how `watch` detects changes and runs in the background on each platform, how unfinished files are detected, and how test environments obtain git-annex.
