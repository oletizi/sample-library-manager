# Scale measurements

**Which figures are of which state of the program**

| Part | Measured at commit | Of the present code? |
| --- | --- | --- |
| [One library](#one-library) | 860c252 | No. Much was built since, also in the steps that are timed |
| [Merging](#merging) | 21333e6 | No, for the same reason |
| [Reading audio once more before it is placed](#reading-audio-once-more-before-it-is-placed) | 5bc3fde and its parent | Yes for that check, at small sizes only |
| [Syncing](#syncing) | - | Not measured at 20,000 or 260,000 samples yet |

The scripts are up to date, and all their comparisons pass in small runs of 300 to 1,000 samples. The large runs on the present code are still to be done: the
computer did not have enough free space for them when this was written. Until then, take the older figures as a rough guide only.

# One library

**These figures are of an earlier state of the program, commit 860c252.** Measured with `npm run scale` (`test/scale/scale.ts`) on
invented files, at 20,000 and at 260,000 samples. One run of each, so these show orders of magnitude on one machine, not a spread.

## Conditions

- macOS 15.7.4, Apple M4 (10 cores), 16 GB of memory, internal solid-state disk with APFS.
- Node 22.24.0, git 2.39.5.
- Every file is 4,096 bytes. 5% have the content of another file. Folders are three deep and filled unevenly;
  some names have accents and spaces.
- One top folder holds 70% of the samples. It is the folder that is moved, and that `log` is filtered to.
- `find` searches for a word that about one sample in six has in its name.
- All of it ran in the system's temporary folder, right after the files were written, so much of what was
  read was probably still cached.
- Other programs were running. Load average at the start: 4.88 (20,000) and 4.01 (260,000).

## Times

Seconds. "Plan" works out what an operation would do; "apply" carries it out. Peak memory is the highest
resident set size of the measuring process up to the end of that step, in MiB. It includes the script's own
list of what it expects, and leaves out the programs it starts (git, cp).

| step | 20,000: seconds | 20,000: peak MiB | 260,000: seconds | 260,000: peak MiB |
| --- | ---: | ---: | ---: | ---: |
| init | 68.10 | 286 | 930.08 | 1230 |
| open | 0.02 | 286 | 0.02 | 1230 |
| status, nothing changed | 0.38 | 305 | 5.09 | 1230 |
| list | 0.21 | 325 | 3.08 | 1230 |
| find | 0.20 | 332 | 2.69 | 1274 |
| move of 70%: plan | 0.43 | 332 | 5.84 | 1367 |
| move of 70%: apply | 9.99 | 380 | 119.52 | 1709 |
| undo of that move: plan | 0.79 | 429 | 11.75 | 1709 |
| undo of that move: apply | 8.85 | 440 | 124.75 | 2470 |
| record one edit: plan | 0.40 | 455 | 7.40 | 2470 |
| record one edit: apply | 0.61 | 480 | 8.80 | 2470 |
| log (5 changes) | 0.02 | 480 | 0.04 | 2470 |
| log of one folder | 0.89 | 480 | 11.17 | 2470 |
| restore to a new folder, same disk | 8.89 | 480 | 158.03 | 2470 |
| check | 4.39 | 480 | 74.73 | 2470 |

The moved folder holds 14,000 samples in the smaller run and 182,000 in the larger.

In both runs, every path and content of the sample folder at the end (after the move, its undo and the edit) and
of the restored folder matched what the script expected, and `check` reported `ok`. These runs did not look at
the folder between the move and its undo.

The script now also compares the folder after the move and after its undo, and reports empty folders and
anything that is not a plain file. A later run of 20,000 passed all of these comparisons. Its times are not
given, since the machine was busy with other work. No run of 260,000 has made these comparisons.

## Not measured

- Audio files of real sizes. `init`, `restore` and `check` read or copy content, so their times with real
  samples may differ.
- A real library's folders and names.
- A folder with files of other programs beside the samples, such as `.asd`. `npm run scale -- --part skipped` measures `status` and
  `record` with one beside each sample, and without them. It has not been run at a large size.
- Linux, and disks that cannot share space between copies.
- Restore to another disk, and network disks.
- A cold cache, such as right after a restart.
- `add`, `delete` and `redo`.
- The space the library's own data takes.

# Merging

**These figures are of an earlier state of the program, commit 21333e6**, before syncing was built. Since 5bc3fde a merge also reads audio
once more before it places it, see [below](#reading-audio-once-more-before-it-is-placed).

Measured with `npm run scale:merge` (`test/scale/merge-scale.ts`) on invented samples, at 20,000 and at 260,000.
One run of each, on the same machine as above. Each part ran by itself (`--part`), so its memory is its own. Load
average at the start: 4.79 to 4.98 (20,000) and 3.51 to 4.96 (260,000). One processor core was busy with another program
all the while.

"Git" is the most memory that the git processes were seen to have together during the step. It is looked at five
times a second, so a short peak can be missed, and 0 means that none was seen. "Program" is as above.

## Two machines that changed one library

Journals only: records without audio, and no sample folder. One machine moves the folder that holds 70% of the
samples. The other edits 1,000 samples in it, moves 1,000 more out of it, and deletes another folder (1,043 samples in
the smaller run, 14,129 in the larger). The 1,000 that both moved are in conflict afterwards.

| step | 20,000: seconds | 20,000: program / git MiB | 260,000: seconds | 260,000: program / git MiB |
| --- | ---: | ---: | ---: | ---: |
| merge: make the journal | 0.50 | 126 / 14 | 4.21 | 257 / 87 |
| ordinary change without conflicts: move a folder | 0.59 | 164 / 8 | 6.30 | 755 / 105 |
| ordinary change without conflicts: edit, move apart and delete | 0.42 | 179 / 0 | 3.60 | 995 / 99 |
| receive, by the one that moved the folder | 0.61 | 243 / 10 | 5.14 | 1225 / 106 |
| merge, by the one that moved the folder | 1.24 | 281 / 16 | 13.78 | 1854 / 171 |
| receive, by the other | 0.98 | 331 / 32 | 12.88 | 1854 / 237 |
| merge, by the other | 1.26 | 331 / 15 | 14.85 | 1854 / 187 |
| ordinary change with 1000 conflicts: edit one sample | 0.44 | 342 / 15 | 3.76 | 1854 / 155 |
| ordinary change with 1000 conflicts: move a folder | 0.59 | 367 / 17 | 5.53 | 1854 / 156 |
| look for problems in the journal (part of `check`) | 1.18 | 390 / 18 | 13.30 | 1854 / 313 |

After the first merge, every record was what the script expects. After both, the two machines had the same records and
conflict entries, all of them compared.

## Receiving many merges that never went back

One machine has 500 open conflicts and has then merged 400 changes of the other, which never took anything back. A
third machine receives all of that at once.

| step | 20,000: seconds | 20,000: program / git MiB | 260,000: seconds | 260,000: program / git MiB |
| --- | ---: | ---: | ---: | ---: |
| one-way merges: receive | 4.13 | 716 / 17 | 10.46 | 1439 / 99 |

`receive` used to look up every conflict copy at every merge. With 2,000 samples, 500 conflicts and 400 merges it took
28.6 s then, and 3.2 s after the change, at the commit of these figures. That was not measured with `npm run scale:merge`, which makes only 100 of each for so
few samples, but with a small script around the same function (`mergeOneWay` in `test/scale/invented-journals.ts`), called
with these numbers. The script is not kept.

## A library with files and conflicts

A sample folder with files of 4,096 bytes. Both machines edit the same 500 samples, and the other one's audio is
already there. So the folder shows 500 conflicts, each with a copy beside its sample.

| step | 20,000: seconds | 20,000: program / git MiB | 260,000: seconds | 260,000: program / git MiB |
| --- | ---: | ---: | ---: | ---: |
| library: init | 61.24 | 254 / 17 | 882.76 | 1202 / 91 |
| library without conflicts: move one sample: plan | 0.48 | 254 / 12 | 6.67 | 1202 / 114 |
| library without conflicts: move one sample: apply | 0.70 | 254 / 0 | 7.06 | 1381 / 114 |
| library without conflicts: move one sample: both | 1.18 | 254 / - | 13.73 | 1381 / - |
| library: record 500 edits: plan | 0.48 | 265 / 11 | 6.27 | 1430 / 115 |
| library: record 500 edits: apply | 2.33 | 286 / 0 | 8.85 | 1565 / 115 |
| library: record 500 edits: both | 2.80 | 286 / - | 15.12 | 1565 / - |
| library: merge | 3.37 | 320 / 14 | 23.20 | 1957 / 116 |
| library with 500 conflicts: status | 0.49 | 327 / 0 | 6.01 | 1957 / 116 |
| library with 500 conflicts: move one sample: plan | 0.45 | 357 / 0 | 6.24 | 1957 / 116 |
| library with 500 conflicts: move one sample: apply | 0.78 | 382 / 13 | 7.93 | 2063 / 116 |
| library with 500 conflicts: move one sample: both | 1.24 | 382 / - | 14.17 | 2063 / - |
| library with 500 conflicts: check | 5.19 | 454 / 12 | 84.51 | 2126 / 178 |

Every path and content of the folder at the end matched what the script expected, and `check` reported `ok`.

The seconds of `init` at 260,000 are from an earlier run, since the computer slept during that step of this one.

Moving one sample at 260,000 takes about 14 s, with or without conflicts, close to the 15 s above which the plan wants it
looked at. In that earlier run, on battery, it took 18.35 s with conflicts, the merge 30.49 s, `status` 7.81 s and
`check` 100.00 s. Where the 14.17 s went:

| part | seconds |
| --- | ---: |
| plan: look at the folder and read the library | 6.24 |
| apply: look again and read again, until the change can be recorded | 3.84 |
| apply: record it in the journal | 0.75 |
| apply: bring the folder up to date | 3.03 |
| apply: save the folder's state | 0.31 |

With conflicts present, recording took 0.75 s instead of 0.13 s. The other parts took about as long without them.

## Listing the history once

The journal's part of `check` lists the objects of the whole history twice, once for records and once for conflict
entries. Tried at 260,000 samples in a scratch copy, one list for both took 16.43 s, and two take 16.38 s and 16.46 s. So it
stays as it is.

## Not measured for merging

- Fetching from another machine: both journals were on one disk. Nor is the audio that has to come with a merge. See
  [Syncing](#syncing).
- A merge after which the folder has to follow a large move of the other machine.
- More than two machines, more than 1,000 conflicts, or a long history of large changes.
- A real library's folders and names, Linux, and a cold cache.
- `undo`, `redo` and `resolve` with conflicts present, and `status` while a change is unfinished.

# Reading audio once more before it is placed

Since commit 5bc3fde, a merge or join reads each stored sound and checks its hash just before it puts it into the sample folder, so that no
damaged copy gets there. To see what that costs, the same merge was timed at that commit and at the one before it. The merge brings new
samples whose audio is in the store already, so that nearly all of it is placing files. Three rounds, in each of which both commits took
turns with three merges, so nine merges for each figure.

| new samples | bytes of each | before: mean (lowest to highest) | with the check | difference |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 4,096 | 1.14 s (1.12 to 1.16) | 1.19 s (1.15 to 1.21) | 0.06 s, 5% |
| 100 | 1,048,576 | 0.49 s (0.47 to 0.51) | 0.56 s (0.53 to 0.58) | 0.06 s, 13% |

So it was some 0.06 ms for each small file and 0.6 ms for each of 1 MiB. The computer had just written these files, so they were read from
memory. From a slow disk, or with more audio than fits in memory, it takes at least as long as reading all of it once. No large library and
no whole join was measured in this way. Same computer as above, load average 2.7 to 4.0.

# Syncing

`npm run scale:sync` (`test/scale/sync-scale.ts`) measures it with invented files of 4,096 bytes and two machines on one computer, which reach
each other over real SSH on loopback. The other machine runs the compiled program. After each step the script compares what the sync tells,
the paths and contents of the folders, and the histories of both machines with what it expects. Its parts:

- `sync`: a sync with nothing to do, and `status`, each with an ordinary machine and with an archive known; a sync after the other machine
  moved 70% of the library; one that sends such a move; and the other machine taking that in.
- `history`: joining a library of which no machine has the audio.
- `join`: joining with all files, with and without an older copy that has nine tenths of them (`--audio-from`).

**There are no figures for 20,000 or 260,000 samples yet.** At 1,000 samples, where all of it takes about a minute, all comparisons passed.
Times at that size say little about a large library, so they are not given.

## Not measured for syncing

- Everything at 20,000 and 260,000 samples, as said. That includes whether a sync with nothing to do stays below 60 s and 4 GiB there.
- Real machines, a real network, a slow or unsteady one, and a Mac with Linux. Over loopback nothing waits for the network.
- Audio files of real sizes.
- More than two machines at a time.

The rsyncs: on this computer the machine that connects ran rsync 3.5.1, and the other one Apple's (`openrsync`), as that is what a command over
SSH finds. That every pairing of the two works is tested in `test/integration/sync/audio-transfer.test.ts`, but only where both are installed.
GitHub's machines, which run the tests for each push, do not have both, so those tests are skipped there.
