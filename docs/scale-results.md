# Scale measurements

Measured with `npm run scale` (`test/scale/scale.ts`) on invented files, at 20,000 and at 260,000 samples.
One run of each, so these show orders of magnitude on one machine, not a spread.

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
- Linux, and disks that cannot share space between copies.
- Restore to another disk, and network disks.
- A cold cache, such as right after a restart.
- `add`, `delete` and `redo`.
- The space the library's own data takes.
