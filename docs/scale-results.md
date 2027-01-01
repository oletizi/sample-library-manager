# Scale measurements

How long the program takes, and how much memory, with 20,000 and with 260,000 invented samples: with [one library](#one-library), when
[merging](#merging), when [syncing](#syncing) two machines, and when a machine [holds only a part](#holding-only-a-part-of-the-library) of the library.

**In short, at 260,000 samples:** a sync with nothing to do took 50 s, or 65 s with an archive, `status` about 9 to 14 s, a
change to one sample about 17 to 23 s, and `init` a quarter of an hour. No process of the program had more than 2.6 GiB. With a history in which 70% of
the samples were moved and moved back, `status` took up to 20.5 s, and a sync with nothing to do and an archive 82 s. Moving one sample by the
command line took up to 30 s. These three are from the part about [holding only a part](#holding-only-a-part-of-the-library).

**Three limits were passed** from which the plan wants a figure looked at: 10 s for `status` once another machine is known (10.1 and 14 s), 15 s for
moving one sample (17 s), and 60 s for a sync with nothing to do, but [only with an archive](#where-the-time-of-a-sync-with-nothing-to-do-goes) (65 s).

The tables are of the program as at commit 56366c7, the first nine rows under [syncing](#syncing) as at 0b017a5, and the part about
[holding only a part](#holding-only-a-part-of-the-library) as at 3fdb1bd, which has conditions of its own, except where a line says that a
figure is of an earlier state. One run of each unless said otherwise, so they show orders of magnitude on one computer, not a spread.

## Conditions

- macOS 15.7.4, Apple M4 (10 cores), 16 GB of memory, internal solid-state disk with APFS, 97% full.
- Node 22.24.0, git 2.39.5, OpenSSH 9.9.
- Every file is 4,096 bytes. 5% have the content of another file. Folders are three deep and filled unevenly; some names have accents and
  spaces. One top folder holds 70% of the samples.
- All of it ran right after the files were written, so much of what was read was probably still cached.
- The computer was in use. One or two system processes kept a core or two busy nearly all the time. The load average was 2.1 to 3.6 at the
  start of the runs of 20,000, and mostly between 3 and 8 during those of 260,000.
- Three parts at 260,000 were repeated, because other programs had pushed the load up, to 45 at the worst: files of other programs, two machines that
  changed one library, and receiving many merges. The tables give the quiet repeat. What the first run gave is said below each.
- Two parts at 260,000 were not repeated though they began under a higher load, which fell soon: one library at 13, and the library with conflicts
  at 12. So the `init` of each ran partly under that load.
- It was kept awake (`caffeinate`), one measurement at a time.

"Peak memory" is the highest resident set size of the measuring process up to the end of that step, in MiB, so it never falls within a table.
It includes the script's own list of what it expects. "Git" and "other machine" are the most memory that those processes were seen to have
together during the step. That is looked at five times a second, so a short peak can be missed, and 0 means that none was seen.

After each step the scripts compare paths, contents and histories with what they expect. In every run given here, all comparisons passed.

A run of 260,000 took at most 3.6 GB on the disk, since copies share their space there.

# One library

`npm run scale -- --part library` (`test/scale/scale.ts`). "Plan" works out what an operation would do; "apply" carries it out. The moved folder
holds 14,000 samples in the smaller run and 182,000 in the larger. `find` searches for a word that one sample in six has in its name.

| step | 20,000: seconds | 20,000: peak MiB | 260,000: seconds | 260,000: peak MiB |
| --- | ---: | ---: | ---: | ---: |
| init | 66.50 | 320 | 956.61 | 1288 |
| open | 0.02 | 320 | 0.02 | 1288 |
| status, nothing changed | 0.64 | 347 | 8.67 | 1395 |
| list | 0.22 | 347 | 3.18 | 1395 |
| find | 0.21 | 347 | 2.92 | 1451 |
| move of 70%: plan | 0.63 | 351 | 10.19 | 1611 |
| move of 70%: apply | 9.77 | 375 | 125.27 | 1800 |
| undo of that move: plan | 1.06 | 486 | 21.94 | 1844 |
| undo of that move: apply | 9.63 | 486 | 132.32 | 2409 |
| record one edit: plan | 0.66 | 516 | 12.43 | 2409 |
| record one edit: apply | 0.85 | 516 | 10.37 | 2409 |
| log (5 changes) | 0.02 | 516 | 0.02 | 2409 |
| log of one folder | 0.98 | 516 | 11.67 | 2409 |
| restore to a new folder, same disk | 8.34 | 516 | 163.55 | 2409 |
| check | 4.57 | 516 | 85.76 | 2409 |

At an earlier state (860c252), before syncing was built, `status` took 5.09 s at 260,000, the plan of the move 5.84 s, that of the undo 11.75 s and
that of the edit 7.40 s. So these take about 1.7 to 1.9 times as long now. Where that comes from was not looked into. The other steps that take more
than a second differ by less than a fifth.

## Files of other programs beside the samples

`npm run scale -- --part skipped`. Half of the files are samples. Each step is timed first with the samples alone, and then with an `.asd` file
beside each, which is skipped. So the folder has twice as many files the second time.

| step | 10,000 samples: seconds | 130,000 samples: seconds | 130,000: peak MiB |
| --- | ---: | ---: | ---: |
| samples alone: status | 0.38 | 3.95 | 784 |
| samples alone: record one edit: plan | 0.31 | 3.78 | 784 |
| samples alone: record one edit: apply | 0.48 | 3.31 | 829 |
| with a skipped file beside each: status | 0.40 | 4.64 | 829 |
| with a skipped file beside each: record one edit: plan | 0.34 | 4.10 | 829 |
| with a skipped file beside each: record one edit: apply | 0.54 | 3.77 | 950 |

So 130,000 skipped files cost some 0.3 to 0.7 s in each step. In the disturbed first run, the three steps with samples alone took 20.63, 8.79 and
7.71 s, with a load of up to 45, and those with skipped files 4.32, 4.09 and 3.81 s.

## Not measured for one library

- Audio files of real sizes. `init`, `restore` and `check` read or copy content, so their times with real samples may differ.
- A real library's folders and names.
- Linux, and disks that cannot share space between copies.
- Restore to another disk, and network disks.
- A cold cache, such as right after a restart.
- `add`, `delete` and `redo`.
- The space the library's own data takes.

# Merging

`npm run scale:merge` (`test/scale/merge-scale.ts`). Each part ran by itself (`--part`), so its memory is its own.

## Two machines that changed one library

Journals only: records without audio, and no sample folder. One machine moves the folder that holds 70% of the
samples. The other edits 1,000 samples in it, moves 1,000 more out of it, and deletes another folder (1,043 samples in
the smaller run, 14,129 in the larger). The 1,000 that both moved are in conflict afterwards.

| step | 20,000: seconds | 20,000: program / git MiB | 260,000: seconds | 260,000: program / git MiB |
| --- | ---: | ---: | ---: | ---: |
| merge: make the journal | 0.69 | 170 / 8 | 6.56 | 773 / 97 |
| ordinary change without conflicts: move a folder | 0.75 | 238 / 12 | 8.12 | 1072 / 103 |
| ordinary change without conflicts: edit, move apart and delete | 0.44 | 279 / 10 | 3.72 | 1161 / 98 |
| receive, by the one that moved the folder | 0.66 | 283 / 13 | 5.55 | 1564 / 129 |
| merge, by the one that moved the folder | 1.94 | 340 / 17 | 19.25 | 2016 / 175 |
| receive, by the other | 1.14 | 363 / 37 | 14.66 | 2016 / 292 |
| merge, by the other | 3.05 | 407 / 21 | 43.63 | 2278 / 189 |
| ordinary change with 1000 conflicts: edit one sample | 0.43 | 481 / 15 | 3.62 | 2278 / 155 |
| ordinary change with 1000 conflicts: move a folder | 0.73 | 541 / 16 | 7.33 | 2278 / 155 |
| look for problems in the journal (part of `check`) | 1.06 | 541 / 31 | 12.66 | 2278 / 310 |

After the first merge, every record was what the script expects. After both, the two machines had the same records and
conflict entries, all of them compared.

Merging takes longer than at an earlier state (21333e6): then it was 13.78 s and 14.85 s at 260,000, now 19.25 s and 43.63 s. Where that comes from
was not looked into. A merge now also checks its own result before it is recorded, which was added in between. In the disturbed first run the two
merges took 23.69 and 58.67 s.

## Receiving many merges that never went back

One machine has 500 open conflicts and has then merged 400 changes of the other, which never took anything back. A
third machine receives all of that at once.

| step | 20,000: seconds | 20,000: program / git MiB | 260,000: seconds | 260,000: program / git MiB |
| --- | ---: | ---: | ---: | ---: |
| one-way merges: receive | 3.84 | 825 / 17 | 10.21 | 1867 / 102 |

It took 10.41 s in the disturbed first run.

## A library with files and conflicts

A sample folder with files of 4,096 bytes. Both machines edit the same 500 samples, and the other one's audio is
already there. So the folder shows 500 conflicts, each with a copy beside its sample.

| step | 20,000: seconds | 20,000: program / git MiB | 260,000: seconds | 260,000: program / git MiB |
| --- | ---: | ---: | ---: | ---: |
| library: init | 62.89 | 313 / 11 | 901.30 | 1338 / 135 |
| library without conflicts: move one sample: plan | 0.63 | 342 / 0 | 8.84 | 1338 / 114 |
| library without conflicts: move one sample: apply | 0.84 | 359 / 12 | 7.69 | 1562 / 114 |
| library without conflicts: move one sample: both | 1.47 | 359 / - | 16.53 | 1562 / - |
| library: record 500 edits: plan | 0.64 | 371 / 0 | 8.73 | 1692 / 114 |
| library: record 500 edits: apply | 2.93 | 371 / 0 | 9.66 | 1870 / 114 |
| library: record 500 edits: both | 3.57 | 371 / - | 18.39 | 1870 / - |
| library: merge | 3.90 | 490 / 13 | 27.07 | 2013 / 116 |
| library with 500 conflicts: status | 0.71 | 490 / 13 | 9.26 | 2042 / 115 |
| library with 500 conflicts: move one sample: plan | 0.59 | 505 / 0 | 8.84 | 2148 / 115 |
| library with 500 conflicts: move one sample: apply | 0.82 | 532 / 12 | 8.37 | 2347 / 115 |
| library with 500 conflicts: move one sample: both | 1.41 | 532 / - | 17.21 | 2347 / - |
| library with 500 conflicts: check | 5.69 | 532 / 12 | 81.14 | 2412 / 177 |

Moving one sample at 260,000 takes about 17 s, with or without conflicts. That is above the 15 s from which the plan wants it looked at. It was 14 s at
the earlier state (21333e6).

## Listing the history once

Of an earlier state (21333e6). The journal's part of `check` lists the objects of the whole history twice, once for records and once for conflict
entries. Tried at 260,000 samples in a scratch copy, one list for both took 16.43 s, and two take 16.38 s and 16.46 s. So it stays as it is.

## Not measured for merging

- A merge after which the folder has to follow a large move is measured with [syncing](#syncing), not by itself.
- More than two machines, more than 1,000 conflicts, or a long history of large changes.
- A real library's folders and names, Linux, and a cold cache.
- `undo`, `redo` and `resolve` with conflicts present, and `status` while a change is unfinished.

# Holding only a part of the library

`npm run scale:sync -- --part holding` (`test/scale/sync-holding.ts`), at commit 3fdb1bd. Three machines on one computer, over real SSH on loopback:
an archive, one that holds all of the library, and one that has released the folder with 70% of the samples. The two others take turns. Where
there is a range, it is the lowest and highest of three. The computer was the same as [above](#conditions), its disk 70% full when looked at afterwards, and in use: the load
average was 3.4 at the start of the run of 20,000, and 5.1 at that of 260,000. All comparisons passed. The files have 4,096 bytes, so reading the
audio takes longer with real samples.

| step | 20,000, holds all: seconds | 20,000, holds 30%: seconds | 260,000, holds all: seconds | 260,000, holds 30%: seconds |
| --- | ---: | ---: | ---: | ---: |
| status | 0.93 to 0.96 | 0.99 to 1.01 | 13.83 to 13.93 | 10.50 to 10.62 |
| sync with nothing to do | 4.05 to 4.11 | 4.33 to 4.36 | 66.44 to 67.11 | 58.55 to 58.98 |
| sync after the other machine moved the 70% | 15.92 | 13.76 | 209.55 | 177.55 |
| sync after it was moved back | 16.36 | 14.04 | 221.95 | 184.57 |
| status, with these two moves in the history | 1.20 to 1.25 | 1.23 to 1.27 | 20.17 to 20.53 | 14.93 to 15.07 |
| sync with nothing to do, with these two moves | 4.87 to 4.91 | 4.74 to 4.76 | 82.06 to 82.60 | 65.72 to 78.15 |
| sync when both machines have changed a sample | 8.45 to 8.48 | 8.66 to 8.71 | 115.42 to 177.70 | 99.23 to 125.59 |

In the last two rows at 260,000, one round of three took much longer than the two others, which were 65.72 and 66.01 s, 115.42 and 115.56 s, and
99.23 and 100.04 s. Why is not known, and the load at that time was not noted.

| step | 20,000: seconds | 260,000: seconds |
| --- | ---: | ---: |
| release of the 70% | 11.61 | 163.41 |
| status while that audio waits to go | 1.08 to 1.13 | 13.46 to 14.13 |
| sync that lets go of it (13,334 and 173,239 files) | 12.23 | 154.16 |
| at the end, release of the 70% on the other machine | 16.30 | 172.18 |
| sync that lets go of it, with a tenth damaged in the archive | 12.69 | 179.96 |
| the sync after that, which sends this tenth and lets go of it | 15.19 | 189.99 |

The measuring process, which has all machines open one after the other, had at most 2,550 MiB, git 242 MiB and the program on the archive 1,393 MiB.

At 260,000, `status` is above its limit of 10 s in every row. The sync with nothing to do is above its 60 s on the machine that holds all, and with
the two moves in the history on both. The program without this is above these limits too, as the [comparison](#beside-the-program-without-this) shows.

## What was corrected after measuring

At d87eb0d, a machine that holds a part read all records and the whole history once more than one that holds everything, for a `status` or a sync. To
follow its rules through moves, it also had git list every file that was moved. At 20,000 samples:

| step, at d87eb0d | holds all: seconds | holds 30%: seconds |
| --- | ---: | ---: |
| status | 0.99 to 1.05 | 1.55 to 1.74 |
| status, with the two moves in the history | 1.19 to 1.23 | 2.32 to 2.36 |
| sync with nothing to do | 4.13 to 4.22 | 4.91 to 5.08 |
| sync with nothing to do, with the two moves | 4.85 to 4.89 | 6.51 to 6.52 |

Commit 3fdb1bd corrected that. Before, a machine that holds everything also read all records for every `mv`, only to find that it has no rules, which
cbd1cbb corrected.

## Beside the program without this

The command lines of 47b6047, where a machine always holds everything, and of 3fdb1bd, each with a library of its own, an archive and no rules. They
took turns, and the median of five is given, that of ten for `mv` of one sample, or a single run for the moves of 70%. The load average was 3.0 to 4.8 with 20,000, and 3.3 to 10.4 with 260,000.

| step | 20,000, before: seconds | 20,000, after: seconds | 260,000, before: seconds | 260,000, after: seconds |
| --- | ---: | ---: | ---: | ---: |
| status | 0.97 | 1.00 | 13.38 | 13.49 |
| sync with nothing to do | 3.81 | 4.09 | 64.15 | 65.51 |
| `mv` of 70% | 10.45 | 11.21 | 124.19 | 124.79 |
| sync that takes that in | 15.60 | 15.61 | 194.16 | 197.97 |
| status, with 70% moved there and back in the history | 1.19 | 1.28 | 17.87 | 18.85 |
| sync with nothing to do, with the same history | 4.50 | 4.86 | 76.08 | 77.05 |
| `mv` of one sample | 2.20 | 2.48 | 29.29 | 29.66 |
| sync when both machines have changed a sample | 7.47 | 8.41 | 104.69 | 110.25 |

At 260,000, single rounds with the two moves in the history were slower in both: up to 20.67 and 22.94 s for `status`, and up to 93.64 and 98.04 s for
the sync. The load was highest then.

The last two steps are 13% slower at 20,000, by 0.3 and 0.9 s, and 1% and 5% slower at 260,000. `mv` asks git a few more short questions, such as
whether there are rules. A sync in which both sides have changes now works out the merge once beforehand, so that it fetches only audio that will
belong here. That alone took 0.75 s at 20,000 and 6.6 s at 260,000.

Moving one sample took 29 s at 260,000, before and after, which is above its limit of 15 s. The 17 s [above](#a-library-with-files-and-conflicts) are
from another history, and without the start of the program.

## Not measured for holding a part

- Audio files of real sizes, and a real network. The archive reads everything that is to go, which takes as long as its disk needs.
- Many rules, or a long history of moves after the rules were written.
- `hold` of a large folder, and `join --hold`.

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
no whole join was measured in this way.

# Syncing

`npm run scale:sync` (`test/scale/sync-scale.ts`). Two machines on one computer, which reach each other over real SSH on loopback; the other
machine runs the compiled program. Each part ran by itself.

"Program" is the measuring process: the script, the `init` before, and the machine that syncs. In the first nine rows it has the library of the other
machine open too. It has also made the move before the seventh row, and the undo of it before the eighth, which are not timed. So the memory in
rows seven to nine is an upper bound for such a sync, not what it needs by itself.

| step | 20,000: seconds | 20,000: program / git / other machine MiB | 260,000: seconds | 260,000: program / git / other machine MiB |
| --- | ---: | ---: | ---: | ---: |
| first sync, both alike | 4.40 | 332 / 12 / 84 | 56.04 | 1698 / 115 / 940 |
| sync with nothing to do | 3.19 | 334 / 12 / 46 | 49.90 | 1716 / 115 / 142 |
| status, another machine known | 0.62 | 354 / 12 / 0 | 10.06 | 1716 / 114 / 0 |
| first sync with an archive, both alike | 3.81 | 374 / 13 / 52 | 64.87 | 1916 / 115 / 137 |
| sync with nothing to do, with an archive | 4.89 | 457 / 12 / 79 | 64.81 | 1916 / 114 / 136 |
| status, an archive known | 2.47 | 463 / 14 / 0 | 13.53 | 1916 / 115 / 0 |
| sync after the other machine moved 70% | 18.90 | 463 / 21 / 125 | 223.99 | 2352 / 203 / 942 |
| sync that sends such a move | 9.00 | 523 / 31 / 167 | 95.92 | 2352 / 249 / 1125 |
| the other machine takes that in with its own sync | 14.50 | 523 / 16 / 2 | 189.08 | 2352 / 186 / 2 |
| join without audio: no machine has any | 7.64 | 402 / 13 / 118 | 96.34 | 1575 / 172 / 729 |
| join, all audio fetched (19,000 files) | 101.15 | 482 / 19 / 143 | not measured | |
| join with `--audio-from`: 17,092 files from the older copy, 1,908 fetched | 88.72 | 482 / 18 / 126 | not measured | |

The memory of the other machine leaves out its rsync.

## Where the time of a sync with nothing to do goes

At 56366c7 it was above the 60 s from which the plan wants it looked at, at 260,000 samples; its memory is well below the 4 GiB. So it was run again
four times, with each command timed. It took 61.4 to 63.4 s, and with an archive 72.6 to 74.2 s. One of them, 62.1 s, went like this:

| part | seconds, about |
| --- | ---: |
| look up in the store here, file by file, whether the audio is there: in two stretches, of 8 and 16 s | 24 |
| the other machine does the same once, when it is asked what it lacks | 11 |
| read all records or contents from the journal: eight times, of which git's reading takes 1.8 to 2.0 s each | 25 |
| all else: log in, compare histories, read the folder's state | 2 |

With an archive, the other machine is asked what it lacks twice, which takes 11 s more.

Since then the store is asked in the order of its folders, the records are not read again if no merge changed them, and what this machine has is only
worked out if there is an archive to send it to. No check was left out for that. Run on the same day at 260,000, before (9d4d052) and after (bd9609e),
once each, with a load average of 2 to 7.4, and for nine tenths of the time of 3 to 6:

| step | before: seconds | after: seconds |
| --- | ---: | ---: |
| first sync, both alike | 59.25 | 46.73 |
| sync with nothing to do | 63.61 | 40.07 |
| status, another machine known | 10.74 | 10.20 |
| first sync with an archive, both alike | 73.66 | 55.43 |
| sync with nothing to do, with an archive | 73.02 | 55.13 |
| status, an archive known | 14.02 | 13.60 |
| sync after the other machine moved 70% | 220.16 | 206.16 |
| sync that sends such a move | 100.26 | 82.99 |
| the other machine takes that in with its own sync | 182.77 | 172.45 |

`status` is still above its limit of 10 s, with 10.20 s, and 13.60 s with an archive known. That it was a little faster can be chance. At 56366c7 it
took 10.6 to 10.9 s in three further runs, and 13.4 to 13.7 s with an archive in four. The difference is reading every version of every record, to tell which samples the archive has not confirmed.
About 6 s of either is looking at the folder.

After that a sync began to tell how many files of the folder are not recorded, for which it looks at the whole folder and reads the records once more.
Run again at 260,000 with that (0b017a5), once, a sync with nothing to do took 49.90 s, which is about 10 s
more, and 64.81 s with an archive. So the latter is over the 60 s again. At 20,000 it took 3.19 s, and 4.89 s
with an archive; that run began under a higher load, of 6 to 12.

## Not measured for syncing

- Real machines, a real network, a slow or unsteady one, and a Mac with Linux. Over loopback nothing waits for the network.
- Joining with files at 260,000 samples.
- Audio files of real sizes.
- More than two machines at a time, and a long history of changes.

The rsyncs: on this computer the machine that connects ran rsync 3.5.1, and the other one Apple's (`openrsync`), as that is what a command over
SSH finds. That every pairing of the two works is tested in `test/integration/sync/audio-transfer.test.ts`, but only where both are installed.
GitHub's machines, which run the tests for each push, do not have both, so those tests are skipped there.
