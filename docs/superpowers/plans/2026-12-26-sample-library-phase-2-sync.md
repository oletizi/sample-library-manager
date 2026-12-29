# Sample Library Phase 2, Part 2: Sync and Join Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Machines that can reach one another over SSH end up with the same history and library after `sync`, a new machine can `join`, and an old copy of the samples can be compared with the library and taken in.

**Architecture:** The machine where the owner types `sync` does all the connecting. It runs our own program on the other machine for everything that needs that machine's judgement (what audio it lacks, whether a history is sound), git for moving history, and rsync for moving audio. Nothing that arrives counts until the receiving side has checked it: history waits on a ref of its own, audio in a folder of its own. The other machine's sample folder is never touched; it follows when its owner runs `sync` there.

**Tech Stack:** As part 1, with the system's `ssh` and `rsync`. No new package.

**Spec:** `docs/superpowers/specs/2026-12-24-distributed-sample-sync-design.md`, sections "Syncing", "Joining a machine that already has files", "Safety" and "Tests that must pass".

## What was tried before writing this

A real `sshd` on loopback, run as an ordinary user, with macOS 15.7, git 2.39 and OpenSSH 9.9. Not tried: Linux, a real network, real audio.

| Tried | Found |
|---|---|
| Apple's `openrsync` and rsync 3.5, each as either end, sending and fetching 1,500 files | All four pairs work with `-rt --ignore-existing --files-from` |
| A remote folder with spaces, a quote and a `$`, given to rsync as a quoted path | Apple's rsync refuses it |
| The same folder, with a program on the other side that goes there and starts rsync | Works in all four pairs |
| A listed file that the sender lacks | Rsync exits 23, whichever is used. If rsync 3 sends, all others arrive. If Apple's rsync sends, nothing arrives that sorts after the missing file: 41 of 89 in a trial (corrected after Task 6; this table said at first that the others always arrive) |
| A connection cut halfway | Rsync exits non-zero. Whole files that had arrived stay; no partial file was found under a final name |
| `git fetch`, and `git push` to a ref outside `refs/heads`, with that folder name | Both work, since git quotes the path itself |
| Programs found by a command run over SSH | On macOS only those in `/usr/bin:/bin:/usr/sbin:/sbin`: git and rsync, but not Node |
| An SSH login | 0.05 s, so tests can use real SSH throughout |

## Global Constraints

- All constraints of part 1 hold: `@/` imports; interfaces first; composition; no `any`, `as Type` or `@ts-ignore`; files under 500 lines; no fallbacks; no mock data outside tests; no hooks; no database; tests use only temporary folders; commit messages carry no AI attribution.
- History is never rewritten, and nothing is force-pushed. Another machine's `refs/heads/*` and `refs/machines/*` are written only by the program on that machine.
- Nothing that arrives is used before the receiving machine has checked it: audio by its hash, history by `checkReceived`.
- Audio is sent before the history that names it, wherever both can be sent.
- A sync changes only this machine's sample folder.
- SSH: `BatchMode=yes`, `StrictHostKeyChecking=yes`, `ConnectTimeout=10`, `ServerAliveInterval=15`, `ServerAliveCountMax=4`, `ClearAllForwardings=yes`, no terminal. The program never writes to `~/.ssh`. Ports, users and keys belong in the owner's SSH config.
- Rsync: only options that both Apple's rsync and rsync 3 have. Files are named one by one, so `*.damaged-*` files are never sent.
- No contact with any machine but loopback in Tasks 1 to 11. Task 12 begins only when the owner says so.
- No host names, user names or private paths of the owner in code, tests, documents or commits.
- No real library is converted. Trials use copies.

## Decisions

These settle what the spec left open or what part 1 handed over. The spec is amended to match.

1. **`join` and taking in old files are two commands.** `join` only makes this machine a member, with a new and empty sample folder. `import <folder>` then compares an old folder with the library. So an interrupted join is finished by `sync`, nothing is written to the shared history before the owner has seen the comparison, and an old folder can be compared again later.
2. **`import` offers a third choice, "leave".** The spec has "this was moved" and "this is another copy". On a drifted copy the usual truth is that the library was tidied up since, and neither applies.
3. **A different file at a path the library uses is added beside it** as `kick (other version).wav`. It is told in the preview and is not a conflict in `status`: the two share no history from which a conflict could be worked out. Only audio that the library never had is added this way; an older version of the sample at that path is not. An import that is run again recognises the files it has put beside others.
4. **The machine that keeps everything is marked on that machine** with `machine --archive`. It receives every version of all audio. The others learn of the mark when they sync, and remember it. In this part all other machines hold the audio of every live sample; older versions come with `sync --all-versions`. The role counts whichever machine connects: an archive that runs `sync` itself fetches every version, also of deleted samples.
5. **Each machine's choice of folders (part 3) needs format 3.** It is not added now: a format should not be frozen around rules that have not been designed. Nothing is lost by waiting, as no real library exists before part 3 is done.
6. **Our own changes are checked by the rules that others apply,** before our branch moves. An ordinary change is checked in itself; a merge also by comparing the whole library with its own writes.
7. **A machine whose history the others refuse joins again** under a new ID into a new folder, and takes its unsent work along with `import`.
8. **Two locks.** `sync.lock` lasts for the whole sync. The library's lock is taken only while merging and updating the folder, so the owner can keep working during long transfers. What another machine asks of us takes neither, or two machines syncing at once would refuse each other. `connect`, `disconnect` and `machine --archive` take `sync.lock` too, so that a sync never writes back an old list of machines. While a sync runs they are `LOCKED`, and nothing is changed.
9. **`status` uses no network.** It tells what was true at the last sync, with its date.
10. **Known is not the same as held.** The journal knows contents whose audio is not on this machine. "Held" and "archived" are only ever said of audio that a machine has confirmed to be in its store after checking its hash, never worked out from the absence of an error.
11. **`import` stores every sound in the old folder that this machine's store lacks,** also where nothing is recorded because the library knows it already. The next sync takes such audio to the archive, as it does with all versions.

**Left for later:** received merges are not worked out again (a faulty program could drop one of several competing writes unnoticed; its audio stays in the history). `apply` trusts the plan it is given, which matters once a web app exists. Git's packs are not tidied up.

## Review Focus

- The other machine's shell prints a greeting when a command logs in: the owner is told that this is in the way and what it printed, not "bad JSON". (Task 5)
- A laptop goes to sleep in the middle of a long first transfer: the next `sync` goes on where it stopped, without sending again what had arrived. (Task 6)
- The owner adds and moves samples while a long sync runs: those commands work, and the sync still ends right. (Task 7)
- Two machines sync with each other at the same moment: neither fails, and after one more sync both are alike. (Task 7)
- The receiving disk is nearly full: refused before anything is sent, with how much is needed and how much is free. (Task 6)

## How a sync goes

1. Take `sync.lock`. Ask each machine for its `hello`, archives first. One that does not answer is noted and passed over.
2. Send each archive the audio it lacks and we have, in every version.
3. From each machine: fetch its history to a temporary ref, check it, and keep it as `refs/machines/<its ID>`. Fetch the audio of the samples live there that we lack; if we are an archive, or with `--all-versions`, that of every content in the received history.
4. Merge every received history that our head does not contain, also those delivered here earlier by machines that cannot be reached now.
5. Fetch the audio that the merged library still lacks, from any machine that has it: for an archive, or with `--all-versions`, every content in the whole merged history, also of deleted samples and replaced versions; otherwise that of live samples. What no machine had is reported. Then bring the folder up to date.
6. For each machine: send the audio it lacks (an archive: all versions; others: live samples), then push our head to the inbox ref that its `hello` gave, and ask it to accept that.
7. Report for each machine what was fetched, what it confirmed to hold of what was sent, whether it accepted our history, and whether it has applied it.

A failure with one machine ends the work with that machine only. The sync as a whole then still exits with 4.

## File Structure

| File | Responsibility |
|---|---|
| `src/manager/merging.ts`, `src/manager/history-log.ts` | Taken out of `sample-library.ts` |
| `src/manager/journal/receiver.ts` | Checking a history on a temporary ref and keeping it, wherever it came from |
| `src/manager/journal/history-source.ts` | Getting a history from a folder or over SSH to a temporary ref |
| `src/manager/sync/types.ts` | The types below |
| `src/manager/sync/ssh.ts` | Running a command on another machine, and telling its failures apart |
| `src/manager/sync/peer-link.ts` | What we can ask of another machine |
| `src/manager/sync/peer-service.ts` | What this machine does when another one asks |
| `src/manager/sync/peers.ts` | The machines we know, and what we last learned of them |
| `src/manager/sync/audio-transfer.ts` | Moving audio in batches |
| `src/manager/sync/sync.ts`, `sharing.ts` | The steps above; what `status` tells of them |
| `src/manager/join.ts`, `src/manager/import-planner.ts` | Joining; comparing an old folder |
| `src/cli/sync-commands.ts`, `sync-lines.ts`, `peer-command.ts` | Their command line |
| `test/integration/sync/ssh-lab.ts`, `machine-lab.ts` | A real `sshd` on loopback; several machines on one computer |

### Shared types (`src/manager/sync/types.ts`, created in Task 3)

```ts
/** `program` is the shell command that starts sample-library there, such as "/opt/node/bin/node /srv/app/dist/cli/main.js". */
export interface PeerAddress { readonly address: string; readonly program: string }
export interface MachineIdentity { readonly id: string; readonly name: string; readonly archive: boolean }
export interface Hello {
  readonly protocol: 1
  readonly format: string                  // of its journal, such as "2"
  readonly library: ChangeId               // the first change of its history
  readonly head: ChangeId
  readonly received: ChangeId | null       // what it has of the machine that asks
  readonly machine: MachineIdentity
  readonly journal: string                 // the folder, for git
  readonly inbox: string                   // the ref to push to, made for the machine that asks
  readonly freeBytes: number
  readonly sharesBlocks: boolean
}
/** One known machine, as `peers.json` keeps it. */
export interface Peer extends PeerAddress {
  readonly machine: MachineIdentity
  readonly lastSync: string | null         // ISO date of the last sync that reached it
  readonly delivered: ChangeId | null      // the head of ours that it last accepted
  readonly applied: boolean                // whether its own head contained that when last asked
  readonly problem: string | null          // why the last attempt failed
}
export interface MachineOutcome {
  readonly name: string; readonly address: string
  readonly reached: boolean
  readonly problem: string | null          // the first thing asked of this machine that was not done, whatever the cause
  readonly audioFetched: number
  readonly audioSent: number               // confirmed by it as held
  readonly audioUnconfirmed: number        // sent or tried, but not confirmed; any makes a problem
  readonly received: boolean               // its changes are in our library
  readonly delivered: boolean              // it has accepted ours
  readonly applied: boolean                // its library contains ours
}
export interface SyncReport {
  readonly head: ChangeId
  readonly affected: number                // samples shown differently here since
  readonly machines: readonly MachineOutcome[]
  readonly missing: readonly LibraryPath[] // no machine that was reached has the audio
  /** The same for contents that only older versions or deleted samples need. Empty unless every version was asked for. */
  readonly missingOldVersions: readonly ContentHash[]
  readonly kept: readonly LibraryPath[]
}
/** What `status` adds. */
export interface Sharing {
  readonly unsent: number                  // changes that no other machine has accepted
  /** Samples with any version that no archive has confirmed, by their present or last path. Null if no archive is known. */
  readonly notArchived: readonly LibraryPath[] | null
  readonly missing: readonly LibraryPath[]
  readonly unmerged: readonly string[]     // names of machines whose changes were delivered here, not merged
  readonly machines: readonly Peer[]
}
```

New error codes: `UNREACHABLE` (no connection, or it broke), `PEER_FAILED` (it answered, but not as our program does), `NO_SPACE`.

---

### Task 1: Room for sync, and our own changes checked as others will check them

**Files:**
- Create: `src/manager/merging.ts`, `src/manager/history-log.ts`
- Modify: `src/manager/sample-library.ts`, `src/manager/journal/{git-journal,received-check}.ts`, `src/manager/planner.ts`, `src/cli/conflict-choices.ts`
- Test: `test/integration/manager/{git-journal,session-merge-random}.test.ts`

**Interfaces:**
- Produces:
  - `createMerging(deps): {mergeLocked(theirs: ChangeId, sender: string, onRecorded): Promise<MergeResult>}`, which takes a history that has been received
  - `createLog(journal: Journal): (filter?: LogFilter) => Promise<readonly Change[]>`
  - `checkReceived(git, known, head, history, scope: 'changes' | 'whole-library'): Promise<void>`
  - `canGoTo(path: LibraryPath, id: SampleId, occupancy: Occupancy): boolean` in `planner.ts`, used by the manager and the CLI alike

- [ ] **Step 1: Move merging and the log out of `sample-library.ts`, with no change in behaviour.** Its target is under 350 lines. Run the whole suite; commit `refactor: take merging and the log out of the library`.
- [ ] **Step 2: Put the rule "can this sample go there" in one place,** and use it in the CLI's choices for conflicts. Existing tests must pass unaltered. Commit.
- [ ] **Step 3: Write the failing tests**

```ts
it('refuses to record a change that others would refuse: the branch stays, and no temporary ref is left')
it('checks a merge of its own against the whole library before the branch moves')
```

  Reach them with a journal whose `commit` is given a delta that names a write its change did not make, and a merge delta that hides a sample. Expected error: `BAD_RECORD`.
- [ ] **Step 4: In `GitJournal.write`, run `checkReceived` on the temporary ref before the branch moves:** `'whole-library'` for a merge, `'changes'` otherwise. Not for the first change of a journal.
- [ ] **Step 5: Measure at 260,000 samples** with `scale:merge`. If an ordinary change gets more than 3 s slower, report where it goes and stop.
- [ ] **Step 6: Let the random sessions have three machines:** after a round of merges in any order until nothing is new, all three have the same records, conflicts and folder. Run 200 seeds once; the suite keeps its usual number. Commit `test: random sessions of three machines`.

---

### Task 2: Audio that arrives late, and a true `status` in the middle of a change

**Files:**
- Modify: `src/manager/{pending-changes,sample-library,library-status,check,unreadable}.ts`, `src/cli/output.ts`, `README.md`
- Test: `test/integration/manager/library-merge-audio.test.ts`, `test/integration/manager/status-pending.test.ts`

**Interfaces:**
- Produces: `finishPending(): Promise<ApplyResult | null>` also puts audio in place that has arrived since, without recording anything. Null if there was nothing to do.

- [ ] **Step 1: Write the failing tests**

```ts
it('finishPending places samples whose audio has arrived since the merge, and the head stays')
it('finishPending returns null when the audio is still missing')
it('finishPending places a new version over the old file, and keeps an unrecorded edit of it')
it('status in a killed merge lists no file of the tool as edited, new or missing')      // each ApplyStep, and 20 random points of the folder update
it('status in a killed merge still lists a real edit, under the sample that it belongs to')
it('status lists an unreadable file whose size and date are unchanged')
```

- [ ] **Step 2: Implement.** After `settle`, project again if a live sample's entry differs from its record and the store now holds its content. In `peekWritten`, lay the projection's notes over the state when a projection has begun, as is done already when the state is lost (`peekRemains`).
- [ ] **Step 3: Correct the three misleading texts from part 1's last review:**
  - The README and `status` on a path that is too long: if an edit came with the move, the old file is gone and its audio is in the store.
  - `check` on a sample behind an unreadable file: it comes back once the file can be read or is gone.
  - The refusal of our own ID: it must not name our machine as the one refused.
- [ ] **Step 4: Run the suite; commit** `feat: put audio in place when it arrives after its merge`.

---

### Task 3: Who this machine is, and which others it knows

**Files:**
- Create: `src/manager/sync/{types,peers}.ts`
- Modify: `src/manager/{machine-file,layout,errors,sample-library,library-init}.ts`, `src/cli/{args,commands}.ts`
- Test: `test/unit/manager/sync/peers.test.ts`, `test/integration/cli/cli-machine.test.ts`

**Interfaces:**
- Produces:
  - `MachineFile` version 2 with `readonly archive: boolean`; version 1 is refused with a message, as no real library exists
  - `Layout` gains `peers` (`peers.json`), `archived` (folder `archived/`), `incoming` (folder `incoming/`) and `syncLock` (`sync.lock`)
  - `loadPeers(file): Promise<readonly Peer[]>`, `savePeers(file, peers): Promise<void>`
  - `requireAddress(address: string): void`, matching `^[A-Za-z0-9_][A-Za-z0-9_.-]*(@[A-Za-z0-9_][A-Za-z0-9_.-]*)?$`; `requireProgram(program: string): void`, matching `^[A-Za-z0-9_~./][A-Za-z0-9_ ~./@%+=:,-]*$`. Otherwise `PEER_FAILED`, which says to use a host from the SSH config, or a small script on the other machine
  - `SampleLibrary.machine(): Promise<MachineIdentity>`, `SampleLibrary.setArchive(archive: boolean): Promise<void>`, which holds `sync.lock`. Whoever calls `savePeers` holds it too, from before `loadPeers`
  - CLI: `machine` shows name, ID and role; `machine --archive` and `machine --no-archive` set the role

- [ ] **Step 1: Write the failing tests:** both files are read back as written; an unknown key, version or malformed address is refused; `-oProxyCommand=x` is refused as an address; `machine --archive` survives reopening the library, and is `LOCKED` while another process holds `sync.lock`.
- [ ] **Step 2: Implement. Step 3: Run the suite; commit** `feat: this machine's role, and the machines it knows`.

---

### Task 4: Receiving history from anywhere

**Files:**
- Create: `src/manager/journal/history-source.ts`
- Modify: `src/manager/journal/{receiver,git-journal,git}.ts`, `src/manager/{merging,sample-library}.ts`
- Test: `test/integration/manager/{journal-receive,journal-inbox}.test.ts`

**Interfaces:**
- Produces:
  - `type HistorySource = {kind: 'folder'; folder: string} | {kind: 'ssh'; address: string; journal: string; ssh: readonly string[]}`
  - `Journal.receive(from: HistorySource, machine: string): Promise<ChangeId>`
  - `Journal.accept(ref: string, machine: string): Promise<ChangeId>` for a ref below `refs/inbox/<machine>/`, which is removed whether it is accepted or refused
  - `Journal.deliver(head: ChangeId, to: {address; journal; ssh}, ref: string): Promise<void>`
  - `Journal.received(): Promise<ReadonlyMap<string, ChangeId>>`, `Journal.firstChange(): Promise<ChangeId>`
  - `createJournalFrom(runner, dir, machine, now, source: HistorySource): Promise<{journal: GitJournal; head: ChangeId}>`, for joining
  - `SampleLibrary.mergeReceived(): Promise<readonly MergeResult[]>` merges every received head that ours does not contain, by machine ID. `mergeFrom` becomes `receive` and then this for the one machine

- [ ] **Step 1: Write the failing tests**

```ts
it('accept checks what is in the inbox, keeps it as refs/machines/<id>, and empties the inbox')
it('accept refuses what receive would refuse, with the same error, and keeps nothing')     // every case in journal-receive-faults
it('refuses an inbox ref that belongs to another machine than the one named')
it('nothing in the inbox counts as known: a merge with it is NOT_FOUND')
it('two deliveries from one machine at once end with the newer one')
it('mergeReceived merges what several machines delivered, and does nothing the second time')
it('a journal made from another one has its head, all its checks, and no change of its own')
it('sweeps temporary and inbox refs older than a day, and leaves younger ones')
```

- [ ] **Step 2: Implement.**
  - Split `receiveHistory` into getting (by source) and accepting (by ref). What the folder source looks at in files (`shallow`, grafts, `.git`) the other machine looks at itself in `hello`.
  - Names of temporary refs become `refs/tmp/<unix seconds>-<uuid>`, and inbox refs `refs/inbox/<id>/<unix seconds>-<uuid>`. The seconds are those of the machine that has the ref, or it could sweep a delivery under way; so `hello` gives the ref to push to.
  - Over SSH, git may use only that protocol (`GIT_ALLOW_PROTOCOL=ssh`), with our ssh command in `GIT_SSH_COMMAND`. The other side runs `env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null` with `upload-pack`, or with `-c receive.fsckObjects=true -c receive.autogc=false` and `receive-pack`.
- [ ] **Step 3: Run the suite; commit** `feat: receive history from a folder, over SSH, or as a delivery`.

---

### Task 5: Asking another machine

**Files:**
- Create: `src/manager/sync/{ssh,peer-link,peer-service}.ts`, `src/cli/peer-command.ts`, `test/integration/sync/{ssh-lab,machine-lab}.ts`
- Modify: `src/manager/process.ts`, `src/cli/{args,main}.ts`, `.github/workflows/node.js.yaml`
- Test: `test/integration/sync/peer-link.test.ts`

**Interfaces:**
- Produces:

```ts
export interface PeerLink {
  hello(): Promise<Hello>
  /** Those of the contents that it does not hold. */
  lacking(contents: readonly Content[]): Promise<readonly Content[]>
  accept(ref: string): Promise<void>
  /** Has it check and take in the audio that was sent, and tell which of these contents its store now holds. */
  adopt(expected: readonly Content[]): Promise<Adoption>
  /** For rsync and git. */
  readonly ssh: readonly string[]
}
export interface Adoption {
  readonly held: readonly ContentHash[]     // of those expected: stored durably, and the stored file has this hash
  readonly refused: readonly string[]       // arrived, but not with the content of its name
}
export function createPeerLink(peer: PeerAddress, asker: string, deps: {runner: CommandRunner; ssh: readonly string[]}): PeerLink
export interface PeerService {
  hello(asker: string): Promise<Hello>
  lacking(contents: readonly Content[]): Promise<readonly Content[]>
  accept(asker: string, ref: string): Promise<void>
  adopt(asker: string, expected: readonly Content[]): Promise<Adoption>
}
```

  - `LibraryDeps.ssh: readonly string[]`, `['ssh']` unless a test says otherwise
  - `SyncProgress = {machine: string; direction: 'fetching' | 'sending'; files: number; ofFiles: number; bytes: number; ofBytes: number}`, in the shared types
  - CLI: `peer hello|lacking|accept|adopt|rsync-out|rsync-in <asker's ID> …`, one JSON value on stdout, errors as `{"error":{code,message,details}}`. `rsync-out` starts the system's rsync in the store, `rsync-in` in `incoming/delivered/<asker>`, passing on every argument and its input and output. They are read before yargs sees the words

- [ ] **Step 1: Build the labs.** `ssh-lab` starts `sshd` on 127.0.0.1 on a free port as this user, with keys made for the test, `StrictModes no` and `UsePAM no`, and gives an SSH config to use with `-F`. It never reads or writes `~/.ssh`, and stops its own process in `afterAll`. `machine-lab` makes machines that each have a library, a config file and a `program` that runs the compiled CLI with it. If `sshd` is missing, the tests fail and say so. The workflow installs `openssh-server` and `rsync` on Linux.
- [ ] **Step 2: Write the failing tests**

```ts
it('hello tells who it is, its role, its head and its library')
it('a host whose key is not known is UNREACHABLE, and the message says to log in once with ssh to compare the key')
it('a refused connection and an unknown host are UNREACHABLE, with what ssh said')
it('a machine without our program is PEER_FAILED: names the command that failed, and --program')
it('a program there that cannot find node is PEER_FAILED, and the message says what to give to --program')
it('a shell that prints a greeting is PEER_FAILED: says so and quotes its first line')
it('a machine without a library there gives NO_LIBRARY, naming the machine')
it('another protocol or journal format says on which machine to update the program')
it('our own ID there is refused: it is a copy of this machine\'s data, and has to join instead')
it('lacking answers for 20,000 contents')
it('works with a library folder that has spaces, quotes and $ in its path')
it('an error of the other machine arrives with its code, message and details')
```

- [ ] **Step 3: Implement.** Ssh exits 255 for its own failures. The remote shell exits 127 for a program that is not there. Everything that `peer` does is allowed while the library's lock is held there.
- [ ] **Step 4: Run the suite; commit** `feat: ask another machine over SSH`.

---

### Task 6: Moving audio

**Files:**
- Create: `src/manager/sync/audio-transfer.ts`
- Modify: `src/manager/blob-store.ts`, `src/manager/sync/peer-service.ts`
- Test: `test/integration/sync/audio-transfer.test.ts`, `test/integration/manager/blob-store.test.ts`

**Interfaces:**
- Produces:
  - `BlobStore.adopt(folder: string): Promise<{adopted: readonly Content[]; refused: readonly string[]}>`: takes in every `aa/<hash>` file whose content matches its name, durably, and removes the rest of the folder
  - `sendAudio(link, contents, deps): Promise<{confirmed: readonly Content[]; unconfirmed: readonly Content[]}>`. `confirmed` is exactly what `adopt` there returned as `held`; the two together are what was asked for. A batch whose answer is lost is unconfirmed
  - `fetchAudio(link, contents, deps): Promise<{fetched: readonly Content[]; lacking: readonly Content[]}>`. `fetched` is what our own store adopted; `lacking` is all the rest
  - Batches of at most 1,000 files or 1 GiB, each adopted before the next begins; `onProgress` with a `SyncProgress` after each

- [ ] **Step 1: Write the failing tests**

```ts
it('sends and fetches audio byte for byte, and the stored files are read-only')
it('takes a file that arrived damaged for refused: it is not stored, and is sent again by the next sync')
it('a sound file that is stored already stays as it is')
it('damaged-* files are never sent')
it('of ten files, three gone from the sender and one damaged on the way: six are confirmed, and four are lacking when asked again')
it('fetching counts in the same way: six fetched, four lacking')
it('a file that arrived but whose confirmation was lost is unconfirmed, and the next run does not send it again')
it('a connection cut in the third batch keeps the first two, and the next run sends only the rest')     // counts files sent
it('two machines deliver to one at the same time, and all of it arrives')
it('a machine can fetch from another while that one delivers to it')
it('what the other machine turns out not to have is told, and the rest arrives')
it('is NO_SPACE before anything moves if the disk would keep less than 1 GiB, with both numbers')
it('works with Apple\'s rsync and rsync 3 on either side')     // where both are installed
```

- [ ] **Step 2: Implement.** Rsync is run as `rsync -rt --ignore-existing --files-from=<list> -e <ssh> --rsync-path='<program> peer rsync-out <our ID>' <address>:./ <folder>/`, and the other way round with `rsync-in`. What we fetch goes to `incoming/fetched/<their ID>`, what is delivered to `incoming/delivered/<their ID>`. No file may be listed that the sender lacks, since Apple's rsync as the sender drops all that sorts after it: ask the other machine what it lacks, or look in our own store, before rsync starts. Exits 23 and 24 mean that some files did not come although rsync went through the list: adopt what came, and go on with the next batch. After any other failure adopt what came, and move no further batch. Neither rsync's exit code nor what it prints ever counts as delivery. Where copies do not share blocks, a file needs twice its size.
- [ ] **Step 3: Run the suite; commit** `feat: move audio between machines`.

---

### Task 7: `sync`

**Files:**
- Create: `src/manager/sync/{sync,sharing}.ts`, `src/cli/{sync-commands,sync-lines}.ts`
- Modify: `src/manager/{sample-library,library-status,check}.ts`, `src/cli/{args,commands,output}.ts`, `src/main.ts`
- Test: `test/integration/sync/{sync,sync-faults,sharing}.test.ts`, `test/integration/cli/cli-sync.test.ts`

**Interfaces:**
- Produces:
  - `SampleLibrary.sync(options?: {machines?: readonly string[]; allVersions?: boolean; onProgress?: (step: SyncProgress) => void}): Promise<SyncReport>`
  - `SampleLibrary.connect(peer: PeerAddress): Promise<Peer>`, `SampleLibrary.disconnect(name: string): Promise<void>`
  - `LibraryStatus.sharing: Sharing`; `CheckReport.oldVersions: readonly ContentHash[]`, for contents that only older versions need, which count against `ok` only on an archive
  - CLI: `sync [machines..] [--all-versions]`, `connect <address> [--program <command>]`, `disconnect <machine>`. Exit code 4 if any machine's `problem` is not null (not reached, history refused by either side, another protocol, audio unconfirmed, or anything else), if `missing` or `missingOldVersions` is not empty, or if a file was kept. 0 only if everything asked for was done

- [ ] **Step 1: Write the failing tests for what a sync does**

```ts
it('after one sync here and one there, both have the same library, folder and history')
it('one direction is enough: the other machine gets history and audio, and its folder stays until it syncs')
it('reports delivered, and applied only once the other machine has merged')
it('passes changes on: what one machine got from a second reaches a third')
it('a new version stays out of the folder until its audio is there; the old file stays')
it('fetches the audio of an edit that wins over a delete, though no machine shows it live')
it('versions made and replaced offline reach the archive')
it('an archive that connects gets them too: replaced versions and deleted samples, and its check is ok, though the other never ran sync')
it('an archive tells which old versions no machine in reach has, exits with 4, and gets them once one that has them is reached')
it('an old version received from a third machine is fetched from whichever machine has it')
it('sends a machine that is no archive only the audio of live samples; --all-versions fetches the rest')
it('with no machine in reach, merges what was delivered earlier and finishes what is pending')
it('unreachable archive: history is exchanged with the others, and status tells what is not archived')
it('keeps an unrecorded edit here, and reports it')
it('a second sync at once moves no audio, records nothing, and leaves the head as it was')
```

- [ ] **Step 2: Write the failing tests for trouble**

```ts
it('an archive restored from an older backup: gets history and audio, says to run sync there, and is right after that')
it('a machine set up again under a new ID at the same address is taken for the new machine, and that is told')
it('a machine with another library is refused, and nothing is changed on either side')
it('two machines that sync with each other at the same moment both succeed')
it('add and mv work while audio is moving, and what they record is sent or shown as unsent')
it('a second sync on this machine is LOCKED and names the first')
it('killed at every step, and then run again, ends as if it had not been')
it('the connection cut at every step: nothing is lost, and the next sync ends right')
it('a machine whose history is refused is told of with its reason, and the others are synced')
it('exits with 4 when a machine that was reached refuses our history, has another protocol, or does not confirm audio; the others are synced')
it('connect, disconnect and machine --archive are LOCKED during a sync, change nothing, and work after it')
it('what is not confirmed is shown as not archived')
```

- [ ] **Step 3: Write the failing tests for `status`:** `unsent`, `notArchived`, `missing` and `unmerged` in each state of the spec's table, with the date of the last sync, and without any network call.
- [ ] **Step 4: Implement as in "How a sync goes".**
  - Send and fetch by the exact head that was merged, not by the branch, which may move.
  - Always ask an archive about every content: its earlier answers may be from before it was restored. Its answer replaces `archived/<its ID>`, a sorted list of the hashes that it holds; later in the sync only confirmed contents are added to it. `lacking` looks at name and size, which is enough because nothing gets into a store unchecked; damage since then is for `check` on that machine to find.
  - A change counts as sent if a head in `refs/machines/*`, or one that a machine accepted, contains it.
  - If a history is refused because it is older than what was received before, still do step 6 with that machine.
  - Text for a refused history of our own: join again, and take unsent work along with `import` (decision 7).
- [ ] **Step 5: Run the suite; commit** `feat: sync machines over SSH`.

---

### Task 8: `join`

**Files:**
- Create: `src/manager/join.ts`
- Modify: `src/manager/library-init.ts`, `src/cli/{args,commands,sync-commands}.ts`, `src/main.ts`
- Test: `test/integration/sync/join.test.ts`

**Interfaces:**
- Produces: `joinLibrary(peer: PeerAddress, to: string, options: {machineName: string; acceptDoubleSpace: boolean; audioFrom?: string}, deps: LibraryDeps): Promise<{library: SampleLibrary; report: SyncReport}>`
- CLI: `join <address> --to <folder> [--audio-from <folder>] [--program <command>] [--name <name>] [--accept-double-space]`

- [ ] **Step 1: Write the failing tests**

```ts
it('a joined machine has the library, the whole history and an ID of its own, and the folder is right')
it('the machine joined through is changed in nothing')
it('--audio-from takes what it can from an old folder, which stays untouched, and fetches only the rest')
it('refuses a folder that is not empty or is a library, and one inside or around --audio-from')
it('asks for --accept-double-space where copies cannot share blocks')
it('killed at every step: run again with the same words, it goes on, and audio that had arrived is not fetched again')
it('a wiped machine that joins again gets a new ID, and the others sync with it')
it('a machine whose own history the others refuse can join into a new folder')
it('writes the config last, and refuses if another library is configured')
```

- [ ] **Step 2: Implement.** Everything up to a library with its history, its peer and an empty folder is made under a temporary name and appears at once, as with `init`; from there on it is an ordinary `sync`. The folder's first state applies no change, so that everything is still to be placed.
- [ ] **Step 3: Run the suite; commit** `feat: join a library over SSH`.

---

### Task 9: `import`: comparing an old folder with the library

**Files:**
- Create: `src/manager/import-planner.ts`
- Create: `src/manager/import-source.ts` (reading the old folder, and checking it again)
- Modify: `src/manager/{types,sample-library,record-planner,plan-input}.ts`, `src/manager/journal/{git-journal,journal-reader}.ts`, `src/cli/{args,commands,output}.ts`
- Test: `test/unit/manager/import-planner.test.ts`, `test/integration/manager/library-import.test.ts`, `test/integration/cli/cli-import.test.ts`

**Interfaces:**
- Produces:

```ts
export type ImportChoice = 'moved' | 'copies' | 'leave'
// Operation gains:
| { kind: 'import'; source: string; choices: readonly {folder: LibraryPath; choice: ImportChoice}[] }   // '' means all of it
// Plan gains `readonly comparison: Comparison | null` and `readonly sources: readonly SourceFile[]` (every file
// that was read), null and empty for other operations:
export interface SourceFile { readonly path: LibraryPath; readonly content: Content; readonly seen: Seen }
export interface Comparison {
  readonly same: number                                   // same path, same content, or put beside it by an earlier import
  readonly older: readonly LibraryPath[]                  // an earlier version of the sample at that path: nothing to do
  readonly added: readonly LibraryPath[]                  // content that the library never had
  readonly besides: readonly {path: LibraryPath; as: LibraryPath}[]
  readonly elsewhere: readonly ElsewhereGroup[]
  readonly unusable: readonly string[]                    // links, special and unreadable files, and names the library cannot have
  /** Known to the library or not, this machine's store has no sound copy of these now. An import stores them. */
  readonly notHeld: readonly LibraryPath[]
  /**
   * Every file was read, none is unusable, the library's history knows the content of each, and this machine's
   * store has a copy of each whose hash was checked just now.
   */
  readonly allHeld: boolean
  /** Files whose content no archive has confirmed, as of the last sync. Null if no archive is known. */
  readonly notArchived: number | null
}
export interface ElsewhereGroup {
  readonly folder: LibraryPath                            // in the source
  readonly choice: ImportChoice | null                    // null: still to be made
  readonly files: readonly {path: LibraryPath; at: readonly LibraryPath[]}[]   // `at` is empty if the library deleted or replaced it
}
```

  - `ApplyResult` gains `readonly comparison: Comparison | null`: for an import, how the source stands after it
  - `Journal.contentsBySample(): Promise<ReadonlyMap<SampleId, ReadonlySet<ContentHash>>>`, over the whole history
  - CLI: `import <folder> [--moved <folder>]… [--copies <folder>]… [--leave <folder>]… [--dry-run]`

**What becomes of a file** is settled in three passes over the whole source. Paths are compared by `pathKey`, files are taken in order of path, and no place is given out before the last pass.

*First, what each file is,* by the first line that fits:

| The library has | Result |
|---|---|
| That content live at that path | `same` |
| A live sample at that path that once had that content | `older` |
| That content live at `<name> (other version)`, with or without a number, beside that path | `same`: an earlier import put it there |
| That content live at other paths, or only in its past | `elsewhere`: the choice for the most specific folder given |
| None of these: content that it never had | new |

*Second, what moves.* A sample that made a file `same` or `older` stays where it is. Each file with the choice `moved` gets, of the other live samples with its content, the first by path, each sample once. All these moves count as made at once, so two samples can change places, and longer rings work too. A move whose destination is still taken by a sample that does not move away is dropped, and this is repeated until no more are dropped, since a dropped one keeps its own place taken. A file without a move left has only `copies` and `leave` open, and stays undecided until one is given.

*Third, places.* With the moves made, each new file and each file with the choice `copies` gets its own path if that is free, and is listed under `added` if it is new. Otherwise it goes beside it as `<name> (other version)`, numbered if need be, and is listed under `besides`. Places given to earlier files of this import count as taken. A file below what is a file in the library is `unusable`. `leave` records nothing, is not remembered, and is asked again by the next import.

**What is stored.** Whatever a file is called above, its content is stored if this machine's store has no sound copy of it. If nothing else is to be done, no change is recorded and the head stays.

**Applying** reads the source again. Another set of files, or a file whose content differs from the plan, even with the same size and date, is `STALE_PLAN`, and nothing is recorded. What is stored is a copy whose own hash was compared with the plan.

- [ ] **Step 1: Write the failing unit tests,** one for each line of the table and each choice, then:

```ts
it('two copies of one sound in the source, one of them where the library has it: the other is no move')
it('swapped names are two moves, and a ring of three is three')                       // in one folder, with 'moved'
it('swapped names where only one of the two folders is given as moved: neither moves, and the first stays undecided')
it('a new sound at a path that a move leaves free is added there, not beside it')
it('a move onto a sample that stays is not offered; copies puts the file beside it')
it('a choice for a folder holds for what is below it, and one for a deeper folder wins there')
it('nothing is applied while a choice is open: NEEDS_CONFIRMATION, naming the folders')
it('moves and additions are one change, and one undo reverses both')
it('a source inside the library folder or its data, or around it, is refused')
it('an older version, a left file and a live sample whose audio is not here: the preview lists them as notHeld and allHeld is false')
it('importing them stores the audio byte for byte, records nothing, leaves the head, and then allHeld is true')
it('audio stored that way reaches the archive with the next sync')
it('a damaged stored copy counts as not held, and an import replaces it')
it('a dry run writes nothing, neither to the store nor to the journal')
it('allHeld is false with an unusable file, or an open choice for content that is not held')
it('a file altered between plan and apply with its size and date kept is STALE_PLAN, also if it was same, older or left')
it('a file that came or went between plan and apply is STALE_PLAN')
it('running it again after additions, copies and moves finds nothing to add and nothing to choose')
it('running it again after a file was put beside another adds no "(other version) 2"')
it('two old folders with different sounds at one path give two versions beside it, and neither is added again')
it('the source is never written to')
```

  The swap and the repeated import run against a real library too, with the folder checked and one undo after it.

- [ ] **Step 2: Implement.** The change is of kind `add`, with a summary such as "Import 312 samples and move 40, from an older copy", without the folder's path.
- [ ] **Step 3: The preview** gives the count of each group, the first files of each, and for every open folder the words to type. Last comes how the old folder stands, before and again after an import: "The audio of every file in <folder> is in this machine's library" only if `allHeld`, or else how many are not and why. Below it, how many of them the archive has not confirmed, with "run sync", or that no archive is known. It never says that the folder can be deleted.
- [ ] **Step 4: Run the suite; commit** `feat: compare an old folder with the library and take in what it lacks`.

---

### Task 10: Several machines at random

**Files:**
- Create: `test/integration/sync/session-sync-random.test.ts`

- [ ] **Step 1: Write it.** Three to five machines on one computer, one an archive. Random steps: every kind of change; an edit in the folder left unrecorded; `sync` with one or all; a machine out of reach; a killed sync; a cut connection; damaged audio on the way; an old folder imported twice; a machine wiped and joined again; the archive put back to an earlier copy. Then all are reachable, and each syncs until nothing is new.
- [ ] **Step 2: At the end check** that all have the same records, conflicts and folder, apart from unrecorded edits, which are all still there; that the archive holds every version that any surviving machine had, also in runs where only the archive connects; that `check` is clean on each; that no temporary ref, inbox ref or incoming file is left.
- [ ] **Step 3: Keep the suite's share under a minute; run 200 seeds once, split over processes.** Commit `test: random sessions of several machines over SSH`.

---

### Task 11: Scale and README

**Files:**
- Create: `test/scale/sync-scale.ts`
- Modify: `docs/scale-results.md`, `package.json` (`scale:sync`), `README.md`

- [ ] **Step 1: Measure over loopback** at 20,000 and 260,000 samples: a sync with nothing to do; one after a move of 70% of the library; joining without audio. With real files at 20,000: joining, with and without `--audio-from`. Run detached with `nohup`. If a sync with nothing to do takes more than 60 s at 260,000, or needs more than 4 GiB, report where it goes and stop.
- [ ] **Step 2: Put the numbers in `docs/scale-results.md`,** with what was not measured.
- [ ] **Step 3: README:** installing on another machine; `--program` where Node is not found; the first login by hand to accept a host key; `machine --archive`; `join`, `import`, `sync`; what `status` says; a machine lost, wiped, restored or refused; that the archive's backup has to include its library data. Keep the warning against use on a real library.
- [ ] **Step 4: Commit** `docs: how to sync, and what it costs`.

---

### Task 12: Between real machines

**Begins only when the owner says so.** Needs from the owner: Node 22 on each machine, an SSH key for each, and how to reach them.

- [ ] **Step 1: Look only,** and report: system, git, rsync and Node versions, free space, and whether the disk shares blocks (decides whether part 4 is needed). Install nothing without asking.
- [ ] **Step 2: Agree with the owner on one scratch folder for each machine.** Everything stays in it, with a config file of its own through `SAMPLE_LIBRARY_CONFIG`.
- [ ] **Step 3: With a copy of a small part of a real library** on two Macs and one Linux machine: join, change on all, sync in every direction, conflicts, Mac to Linux and back, names with accents, a cable pulled in the middle, an edit made from an old version. Compare every file by content.
- [ ] **Step 4: With a copy of the whole library:** join with and without `--audio-from`, a changed copy taken in with `import`, times written down.
- [ ] **Step 5: The archive restored from an older copy** of its scratch folder; then a wiped machine rebuilt.
- [ ] **Step 6: Report to the owner, and remove exactly the scratch folders that were made,** after the owner has agreed.

After the last task: the whole suite here and in CI on both systems.

## What part 3 and part 4 get from this

- Part 3 (holding part of the library): format 3 with each machine's choice of folders; "not held" in `status`; `release` relies on `archived/<ID>`, but must ask the archive again before it removes anything; how `check` treats audio that is absent on purpose.
- Part 4 (linked folders): decided by what Task 12 finds out about the disks.
