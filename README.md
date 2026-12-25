# Sample Library Manager

Keeps a history of an audio sample library. You work with an ordinary folder of files; the `sample-library`
command moves, deletes and records them, keeps every version of their audio, and can reverse a change.

## Before you use it

- **Do not use it on your real library yet. Try it on a copy first.**
- **It works on one machine so far.** There is no syncing between machines.
- **Back up the library data folder along with the samples.** It is beside your sample folder, named after it:
  `Samples` has `Samples.library-data`. It holds the history and a copy of the audio of every version. Without
  it there is no history and nothing to undo.

## Requirements

- macOS or Linux (on Linux, `flock` from util-linux)
- Node 22 or later
- Git 2.38 or later

## Install

From a copy of this repository:

```sh
npm install
npm run build
npm link          # makes the sample-library command available
```

Without `npm link`, run `node dist/cli/main.js` in place of `sample-library`.

## Start

```sh
sample-library init ~/Audio/SamplesCopy
```

`init` only reads the folder. It makes `SamplesCopy.library-data` beside it and remembers the library in
`~/.config/sample-library/config.json`:

```json
{"version":1,"folder":"/full/path/to/SamplesCopy"}
```

`init` on a folder that is a library already, when no other is configured, connects to it and changes nothing
else.

Set `SAMPLE_LIBRARY_CONFIG` to the path of another file to keep more than one library.

On a disk that can share space between copies (APFS on macOS, for example), the data folder takes little extra
room. On other disks every sample takes twice its space, and `init` asks for `--accept-double-space`.

## Commands

| Command | What it does |
|---|---|
| `init <folder> [--name <name>] [--accept-double-space]` | Make a library from an existing folder |
| `add <files..> [--into <folder>]` | Copy files or folders into the library, at its top unless `--into` says where |
| `mv <from> <to>` | Move or rename; `<to>` is the whole new path |
| `rm <path>` | Delete a sample or a folder (it stays in the history) |
| `record [paths..]` | Record files you edited or created in the library folder |
| `status` | Show what is not recorded, and anything wrong |
| `ls [path]` | List samples |
| `find <text>` | List samples whose path contains the text |
| `log [path] [--since <day>] [--until <day>] [--limit <n>] [--machine <name or ID>]` | Show the history, newest first |
| `show <change>` | Show what a change did |
| `undo <change> [path]` | Reverse a change, or its part under a path |
| `redo <change> [path]` | Reapply an undone change |
| `restore --at <change> --to <folder>` | Rebuild an earlier state in a new or empty folder |
| `check` | Verify the stored audio and history, and list samples that are missing, edited or waiting in the folder (can take hours) |

A `<change>` is the ID that `log` shows, or at least its first 7 digits.

Options for every command:

- `--yes`: do not ask. A change to more than 100 samples asks first, and without a terminal needs this.
- `--dry-run`: show what `add`, `mv`, `rm`, `record`, `undo` or `redo` would do, without doing it. If an earlier
  change was interrupted, it is finished first.
- `--json`: print one JSON value, for scripts.

### Paths

A path in the library may be written absolutely, or relative to the current folder when you are inside the
library folder. From anywhere else, it is relative to the top of the library. Listings show paths from the top.
Write `--` before a name that begins with `-`.

### Editing files

Edit or add files in the library folder with any program, then run `sample-library record`. Unrecorded edits
are not overwritten. Move, rename and delete with `sample-library mv` and `rm` rather than the Finder: a file you
remove by hand stays in the library and is put back by the next change.

A file that is locked, or in a read-only folder, stays where it is when the library would move or delete it. The
rest of the change is carried out, `status` lists the file as not up to date, and the next change tries it again.

Names that differ only in letter case or Unicode form count as the same, as they do on a Mac: `straße.wav` and
`STRASSE.wav` too.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Error, or `check` found problems (missing, edited or waiting files in the folder do not count) |
| 2 | The command line was not understood |
| 3 | Confirmation was needed and not given; nothing changed |
| 4 | Recorded, but some files were left out, kept as they were (one is in the way, locked or in a read-only folder), or are missing; or something failed before the folder was up to date, which the next change finishes |

## For programs

The same operations are exported by the package (`initLibrary`, `openLibrary`); see `src/main.ts`. The package
also still exports the earlier module for loading a folder of samples as a JavaScript tree and copying it
(`FilesystemLibraryFactory`, `Library`).

### CI
[![<ORG_NAME>](https://circleci.com/gh/oletizi/sample-library-manager/tree/main.svg?style=shield)](https://circleci.com/gh/oletizi/sample-library-manager?branch=main)
### Coverage
![Branches](./badges/coverage-branches.svg)
![Functions](./badges/coverage-functions.svg)
![Lines](./badges/coverage-lines.svg)
![Statements](./badges/coverage-statements.svg)
![Jest coverage](./badges/coverage-jest%20coverage.svg)
### Activity
![Last commit](https://img.shields.io/github/last-commit/oletizi/sample-library-manager)
