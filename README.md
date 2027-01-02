# Sample Library Manager

Keeps a history of an audio sample library. You work with an ordinary folder of files; the `sample-library`
command moves, deletes and records them, keeps every version of their audio, and can reverse a change.

## Before you use it

- **Do not use it on your real library yet. Try it on a copy first.**
- **Working on several machines is new, and has hardly been tried between real machines.** Most tests are between libraries on one
  computer, over real SSH. One trial, with a copy of a library, was between a Mac and a Linux machine in one home network. A slow
  network and two different Macs have not been tried. See [Several machines](#several-machines).
- **Back up the library data folder along with the samples.** It is beside your sample folder, named after it:
  `Samples` has `Samples.library-data`. It holds the history and the stored audio, also of the older
  versions that this machine has. Without it there is no history and nothing to undo.

## Requirements

- macOS or Linux (on Linux, `flock` from util-linux)
- Node 22 or later
- Git 2.38 or later
- For several machines: ssh and rsync, which macOS has, and on each machine that others connect to, a running SSH server (on a
  Mac: System Settings, General, Sharing, Remote Login)

## Install

From a copy of this repository:

```sh
npm install
npm run build
npm link          # makes the sample-library command available
```

Without `npm link`, run `node dist/cli/main.js` in place of `sample-library`.

Do the same on every machine that is to have the library, and **update all of them together**: machines with different versions may not
sync with each other, and then say so. A library of the earlier format, from before a machine could
[hold only some folders](#keep-only-some-folders-on-a-machine), is not read and not converted. Its samples are ordinary files. To begin anew with
them, give the `.library-data` folder beside the sample folder another name, and run `init`. The history and the older versions stay behind in the
old folder.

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

Set `SAMPLE_LIBRARY_CONFIG` to the path of another file to keep more than one library. A command over SSH often does not see what you
set in your terminal. So for a library that is not the default one of the other machine, put the setting into
[`--program`](#set-up-another-machine): `--program "env SAMPLE_LIBRARY_CONFIG=/full/path/other.json sample-library"`.

On a disk that can share space between copies (APFS on macOS, for example), the data folder takes little extra
room. On other disks every sample takes twice its space, and `init` and `join` ask for `--accept-double-space`.

## Commands

| Command | What it does |
|---|---|
| `init <folder> [--name <name>] [--accept-double-space]` | Make a library from an existing folder |
| `join <address> --to <folder> [--hold <folder>].. [--audio-from <folder>] [--program <command>] [--name <name>] [--accept-double-space]` | Become a member of the library that another machine has; see [Several machines](#several-machines) |
| `add <files..> [--into <folder>]` | Copy files or folders into the library, at its top unless `--into` says where |
| `import <folder> [--moved <folder>].. [--copies <folder>].. [--leave <folder>]..` | Compare an older copy of the samples with the library, and take in what that lacks; see [An older copy](#an-older-copy) |
| `mv <from> <to>` | Move or rename; `<to>` is the whole new path |
| `rm <path>` | Delete a sample or a folder (it stays in the history) |
| `record [paths..]` | Record files you edited or created in the library folder |
| `status` | Show what is not recorded, what this machine does not hold, conflicts between machines, and anything wrong |
| `ls [path]` | List samples, also those that this machine does not hold |
| `find <text>` | List samples whose path contains the text, wherever they are held |
| `log [path] [--since <day>] [--until <day>] [--limit <n>] [--machine <name or ID>]` | Show the history, newest first |
| `show <change>` | Show what a change did |
| `undo <change> [path]` | Reverse a change, or its part under a path |
| `redo <change> [path]` | Reapply an undone change |
| `resolve <path>` | Accept what is shown where machines changed the same thing; see [Conflicts](#conflicts) |
| `hold [folders..] [--only]` | Have these folders on this machine, with `--only` no others; without folders, show which it has; see [Keep only some folders](#keep-only-some-folders-on-a-machine) |
| `release <folders..>` | Take these folders out of the sample folder of this machine; they stay in the library |
| `restore --at <change> --to <folder>` | Rebuild an earlier state in a new or empty folder |
| `connect <address> [--program <command>]` | Get to know another machine of this library; see [Several machines](#several-machines) |
| `disconnect <machine>` | Forget another machine; what came from it stays |
| `sync [machines..] [--all-versions]` | Exchange changes and audio with the machines that you connected, or only with those that you name |
| `machine [--archive \| --no-archive]` | Show this machine's name, ID and role, or set the role |
| `check` | Verify the stored audio and history, and list samples that are missing, edited or waiting in the folder (can take hours) |

A `<change>` is the ID that `log` shows, or at least its first 7 digits.

`machine --archive` marks this machine as [the one that keeps everything](#one-machine-keeps-everything).

Options for every command:

- `--yes`: do not ask. A change to more than 100 samples, also a `hold` or `release`, a `resolve` that settles more than one conflict, or a
  `record` of a file that is [matched by its place only](#editing-files) asks first, and without a terminal needs this.
- `--dry-run`: show what `add`, `import`, `mv`, `rm`, `record`, `undo`, `redo`, `resolve`, `hold` or `release` would do, without doing it. If an earlier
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

`record` ignores missing files. So if you removed a sample by hand, delete it with `sample-library rm` too. If you moved or renamed
one by hand, settle that before the next `sync`:

```sh
sample-library rm Drums/hat.wav       # where it was
sample-library record                 # takes it in where it is now
```

With `record` alone you get both: the file is a further sample at its new place, and the old one comes back.

The library notes in its data folder what it last wrote to the library folder. If that note is lost or damaged, it is
made again from the files. A file whose audio its sample never had is then matched with the sample by its place only: it
may be an edit of that sample, but also of another one, or a file of your own. `status` lists such files apart, with what
to type if one is something else, and `record` asks before it takes one for an edit. One with a name that
[other programs use](#files-of-other-programs) can only be taken in from outside the library folder, under another name.

If a new file of yours has the name of a sample that is in the library, such as one that came from another machine, `record`
leaves it alone and the sample is not in the folder. `status` shows how to give your file another name; once that is
recorded, the sample is put in its place. If it is a [file of another program](#files-of-other-programs), move it out of the way
instead: the next sync or change puts the sample there.

A file that is locked, or in a read-only folder, stays where it is when the library would move or delete it. The
rest of the change is carried out, `status` lists the file as not up to date, and the next change tries it again.

A file or folder that cannot be read is left exactly as it is, since nobody can tell whether it holds an edit. `status`
lists it, and everything else goes on. Until it can be read again, or a file is moved out of the library folder, its
samples cannot be deleted or get other audio, and nothing is put into such a folder.

A file or folder name can have up to 255 plain letters, fewer with accents or in other scripts. A file whose name is
longer is left alone and listed by `status`. Each system also limits how long a whole path may be, counted from the top of
the disk. A sample whose path is too long for one machine's disk stays in the library: `status` lists it there, and `mv`
to a shorter path, `undo` or `rm` settle it. Its old file stays where it was, unless another machine edited its audio too: then
the old file is gone, and its audio is in the store. Other machines may have room for that path.

Names that differ only in letter case or Unicode form count as the same, as they do on a Mac: `straße.wav` and
`STRASSE.wav` too.

### Files of other programs

Some programs and systems leave files of their own beside samples. They are no part of the library, whatever the letter case of
their names:

- macOS: `.DS_Store`, and files whose name begins with `._`
- Windows: `Thumbs.db` and `desktop.ini`
- Ableton Live: `*.asd`, and the folders `Ableton Project Info` and `Ableton Folder Info`
- Native Instruments: `*.db-conch`, `.metadata`, and the folder `PAResources`
- REAPER: `*.reapeaks`; Adobe: `*.pkf`; Sound Forge: `*.sfk`

A folder on this list is skipped with everything in it. Everything else is taken in, also presets, kits, racks, clips, sets,
documents and pictures.

Skipped files stay on the disk as they are, and are not synced. So settings that a program keeps in them, such as the warp markers in
an `.asd` file, stay on the machine where they were made. `init`, `add`, `record` and `import` say how many they skipped, without
`.DS_Store`. To name such a file in `add` or `record`, or to give a sample such a name with `mv`, is refused.

If a folder on this list cannot be read, nobody knows how many files are in it, or whether some are samples of yours. It is then
not in that number, but named beside it. With `--json` the number is `metadataFiles`, and these folders are
`unreadableMetadataFolders`.

Moving or deleting samples, or a whole folder of them, leaves the skipped files where they were, and the folder with them. Only
`.DS_Store` goes with a folder that has nothing else left in it.

A sample that is in the history under such a name, for example from a machine with another version of this program, stays a
sample: it is shown in the folder, and `status`, `record`, `sync` and `check` treat it as any other. `mv` can give it, or a folder
on this list, another name of this kind. A sample with an ordinary name cannot get one, not even a conflict copy such as
`desktop (conflict 1a2b3c4d).ini`, so listen to both before you delete `desktop.ini`.

To skip more, add to the lists in `src/manager/skipped-files.ts`.

### An older copy

If you have an older copy of the samples in some folder, compare it with the library:

```sh
sample-library import /old/Samples --dry-run
```

This reads every file in both, and shows what is in the library already, what is new, and what cannot be taken in, such as links. Without
`--dry-run` the new files are added at the paths that they have in the older copy. If something else is there, the file goes
beside it, as `kick (other version).wav`. An earlier version of a sample stays in the history and changes nothing in the folder. The
older copy is only read.

The library can have the audio of a file at another path, or have had it once. For each folder with such files, say what they are:

- `--moved <folder>`: move the samples to where the files are in the older copy
- `--copies <folder>`: add the files as further samples
- `--leave <folder>`: leave the library as it is; the next import asks again

The folders are those in the older copy, and `.` is all of it. A choice holds for what is below the folder too, except for a folder
below that is named itself. `--moved` can stand with one of the others for the same folder, which then holds for the files that no
sample can move to. Until everything is settled, nothing is changed, and the words to type are shown.

All that an import adds and moves is one change, which `undo` reverses. Audio of the older copy that this machine lacks, or has only
damaged, is stored whatever becomes of the file, also that of earlier versions and of files that are left. If there is nothing else to
do, no change is recorded and the library folder stays as it is: samples that were waiting for that audio get their files with the
next `sync` or change.

At the end it says whether the audio of every file in the older copy is in this machine's library, which it has checked by reading
both, and whether an archive said at the last sync that it has it too. [Files of other programs](#files-of-other-programs) are not read or
taken in; if there are any, it gives their number and speaks of every other file. If a folder of theirs cannot be read, it names that,
and says that what is in it is not known. That goes for your own files with such names too: to have one taken in, or its audio for a
sample that lacks it, give it another name in the older copy first. If this machine is the archive, it says whether another one has. If a
file came, went or changed while the older copy was read, it does not say that everything is here, but names what changed: leave the
folder alone and compare again. Nor does it say so of a folder without files, such as that of a disk that is not connected.

Reading a large copy can take hours, and each import reads it anew. How far it is, is shown now and then. The library is locked all
that time, also with `--dry-run`: other commands that change it, and the part of a `sync` that merges, find it in use.

### Several machines

Machines sync over SSH, directly with each other. There is no server in between: any machine can sync with any other that it can
reach, and one connection serves both directions. But a machine that holds only some folders
[passes on only the audio of those](#keep-only-some-folders-on-a-machine). Little has been tried between real machines yet, so begin with a copy.

Do not copy `Samples.library-data` to a second computer as a short cut: such a copy is refused when it syncs with the first. Use `join`, which can
take the audio from a copy of the samples. Only if the first computer is no longer in use may another one
[take its place](#a-machine-is-lost-wiped-restored-or-refused) with its library data.

#### Set up another machine

1. Install `sample-library` there, in the same version as on the others.
2. Give the machines names in your SSH config, with the port, user and key if they need any. On the new machine, log in once by hand:

   ```sh
   ssh studio
   ```

   The first time, ssh shows the key of the other machine and asks whether to go on. Compare it before you say yes; on the other
   machine, `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` shows it. After that, `ssh studio` has to work without any question, so
   with a key and not a password: `ssh-keygen` makes one, `ssh-copy-id studio` puts it on the other machine, and `ssh-add` remembers its
   passphrase. `sample-library` never accepts a key for you, and changes nothing in `~/.ssh`.
3. Join the library, on the new machine:

   ```sh
   sample-library join studio --to ~/Audio/Samples
   ```

4. If the other machine is to start a sync too, do step 2 the other way round first: this machine needs Remote Login, a name in the SSH
   config of `studio`, and one login by hand from there. Then, on `studio`: `sample-library connect laptop`.

**If Node or `sample-library` is not found.** A command that logs in over SSH often finds fewer programs than your terminal does. Then
`join` and `connect` say so. In a terminal on the other machine, `command -v node` shows where Node is. Give that, and the full path of
`dist/cli/main.js` in your copy of this repository there:

```sh
sample-library join studio --to ~/Audio/Samples --program "/opt/node/bin/node /srv/app/dist/cli/main.js"
```

Put a path with spaces in quotes, and then the whole command in quotes of the other kind:

```sh
sample-library join studio --to ~/Audio/Samples --program '/opt/node/bin/node "/Volumes/My Disk/app/dist/cli/main.js"'
```

It is remembered. To change it, run `connect` again with another `--program`.

**If each connection from a Mac takes 5 s longer than it should.** That is so for a name in your SSH config with a `HostName` that ends with
`.local`, if that machine has no IPv6 address: macOS waits for one. Add `AddressFamily inet` to that entry. If the address that you give to
`sample-library` ends with `.local` itself, this is done for you.

**If something is printed at login.** A greeting from a file such as `~/.zshenv` or `~/.bashrc` is in the way, and is quoted in the
message. Have that file print only in a terminal.

#### join

`join` makes this machine a member, with an ID of its own, the whole history, and the samples in the folder that you name, which
must be new or empty, except for [files of other programs](#files-of-other-programs). It changes nothing in the library or the samples
of the other machine, and remembers that machine for `sync`.

If this machine has an older copy of the samples, `--audio-from <folder>` takes the audio from there that is still the same, and only
the rest is fetched. Names and dates do not matter for that. The older copy is only read, and what else is in it is not taken in: for
that, use [`import`](#an-older-copy) afterwards. A file in it that cannot be read is listed, and links are not followed. It can also be the
sample folder of another library.

To have only some folders of the library on this machine, name them with `--hold`; see
[Keep only some folders](#keep-only-some-folders-on-a-machine).

If `join` is interrupted or ends with exit code 1, run the same command again: it goes on, and audio that has arrived is not fetched
again. If you name another machine or folder meanwhile, it says so, and gives the command for going on, and what to move away to begin
anew. If it ends with exit code 4, this machine is a member, but something is not here yet; from then on `sync` goes on.

A machine that is set up for a library already does not join another one. To have the new one take its place, first give the config
file another name. The old library stays as it is.

#### sync

```sh
sample-library sync                   # with every machine that this one knows
sample-library sync studio            # only with that one
```

**Only what is recorded is sent.** If you edited or added files, run `sample-library record` first. `sync` says how
many new or edited files in the folder are not recorded, or cannot be read, and can end with 0 all the same; `status` lists them.

**If no other machine is connected**, `sync` says that nothing was sent, and ends with exit code 4. That is so too on a machine to
which others connect, if it is connected to none itself: it takes in what they have sent, but cannot know whether they have all that it has.

`sync` fetches what the other machines have changed, merges it, and brings your sample folder up to date. It also sends them the
changes recorded here and the audio for them. It never touches their sample folders: they show your changes once `sync` is run there. If one
machine cannot be reached, or something is wrong with it, the others are synced all the same, and the exit code is 4. You can go on
working meanwhile.

If the connection breaks, run `sync` again. Audio that has arrived is not sent again.

Audio is only moved if at least 1 GiB stays free on the disk that receives it. Where copies cannot share space, that includes the copies
in the sample folder. For another machine that audio is sent to, this goes by its history: if its folder has not caught up with that,
it can need more.

**If every sync ends with 4 and says "Left as they were in the folder".** `status` tells why. One reason does not go away by itself: you deleted a
sample, but its stored audio is lost, so the file in the folder may be the last copy. It is left there until you decide. To keep it, move it
out of the library folder; to have it as a sample again, add it from there with `sample-library add`. If you do not want it, delete the
file by hand.

If stored audio on this machine is damaged, `sync` fetches it anew from a connected machine that has it whole, once `check` has found the
damage or a sample needed that audio and could not be put in the folder. The damaged file stays beside the new one until you delete it. If
there is no sound copy on this machine after a sync, it ends with exit code 4. It names the samples, or it says that audio did not arrive whole, and
then `status` names them. Perhaps no machine that was reached has the audio whole, or it was damaged on the way. The next sync tries again.

What was found damaged is noted in the file `damaged-audio` of the library data. If that file cannot be read or written, `status`, `sync` and
`check` say so and go on; the exit code does not change for it. `check` makes a new one, or says that it cannot.

A sync goes through the whole library each time, also if nothing has changed. With 20,000 small invented files that took 3 s, and with 260,000 it took
50 s, or 65 s if the other one is an [archive](#one-machine-keeps-everything). That was between two libraries on one computer; a real network
adds to it. More figures are in [Scale measurements](docs/scale-results.md).

#### One machine keeps everything

An ordinary machine gets only the audio of the samples as they are now, of the folders that it holds, and nobody sends it versions that
were replaced or deleted. So choose one machine with enough space to keep them all, and run this on it:

```sh
sample-library machine --archive
```

From then on a sync brings it every version of all audio that the other machine has, and its `check` finds problems if a version is
missing. The others learn of it with their next `sync`. `sync --all-versions` fetches every version once to an ordinary machine too, of all
that it holds. A deleted sample counts there by the folder that it was in last.

An archive always holds the whole library. A machine that [holds only some folders](#keep-only-some-folders-on-a-machine) cannot become one
until it holds all of them again, and an archive cannot release any.

**Back up the archive with its library data**, `Samples.library-data`, and not only the sample folder. Older versions and
deleted samples may be nowhere else, and without it there is no history. If other machines hold only some folders, the archive can also have the
only copy of samples that are in the library now. **Then its backup is the only second copy of them.** Back up both together; how to go back to
them is under
[Restored](#a-machine-is-lost-wiped-restored-or-refused). `sample-library` cannot see your backup, so "archived" never means backed up.
Run `check` on the archive about once a month: it notices damaged or missing audio while the backup still has it.

**What came to the archive after its last backup is not in that backup.** If other machines have let go of it since, it is on the archive's disk
alone. So back up the archive again after a sync that [freed space](#keep-only-some-folders-on-a-machine) on another machine.

What each archive said at the last sync that it has is noted in a file of its own in the folder `archived` of the library data. If one cannot be
read, `status` and `import` say so and go on, and count nothing on it. The next `sync` with that machine makes a new one.

#### Keep only some folders on a machine

A laptop often has too little space for everything. Each machine can choose which folders of the library it has. The library stays the same
everywhere: `ls` and `find` list every sample on every machine, and mark those that are "not on this machine". You can also move and delete
them from there.

**First set up an [archive](#one-machine-keeps-everything), and back it up with its library data.** What you release here may
then be only there.

**A machine passes on only the audio of the folders that it holds.** So if you add or edit samples on a machine, sync that machine with an archive
itself, or with machines that hold those folders and sync with an archive. A machine that does not hold them passes on that the samples are there, but not
their audio. That can then be on one disk only, though the syncs on both machines end with 0. `status` names such samples, and says that the
machine that has the audio has to sync.

On a new machine, choose when it joins. Name each folder by its place in the library. Only these are fetched, and only they need space:

```sh
sample-library join studio --to ~/Audio/Samples --hold Drums --hold "Field Recordings"
```

On a machine that has the library already:

```sh
sample-library release Loops          # take a folder out of the sample folder of this machine
sample-library hold Loops             # have it again
sample-library hold Drums --only      # have this folder, and no other
sample-library hold                   # show what this machine holds
```

In the library folder, `sample-library hold .` holds the whole library again.

- Rules are for whole folders, not for single samples. The rule for the innermost folder counts: you can release `Drums` and hold `Drums/Kicks`.
- A machine without rules keeps everything, and each machine starts that way unless it joined with `--hold`.
- The rules belong to one machine. `release` on the laptop changes nothing on the others.
- If a folder is moved with `mv`, on whatever machine, its rule goes with it.
- A sample that is moved to a folder that is not held here leaves this machine, and one that is moved to a held folder comes. If you `add`
  files to a folder that is not held here, they are recorded, and do not stay in the sample folder.
- `undo` does not reverse a `hold` or a `release`. Type the opposite command. `undo` tells you which one.
- `undo` and `redo` of other changes also work if only an archive has the audio that they need. The files then come with the next `sync`.
- If you put this machine back from a backup and choose folders again before it has synced, the choices from before and after stand side by side.
  Everything that either of them keeps is kept. `sync` and `status` say so, and which folders are held now. Type `hold` or `release`
  once more to settle it.

**`release` takes the samples out of the folder at once, but the space becomes free later.** It works without a network too. The samples leave your
sample folder, and their audio stays in the library data. Files of [other programs](#files-of-other-programs), such as `.asd` files, stay in the folder.
Then type `sync` on this machine. If it reaches an archive, it asks that to read its own copies. What the archive finds whole is then removed here,
and the sync says how much that was. Older versions go in the same way. Until then `status` says how much still takes up space. That is no error.
A sync that you type on the archive, or on any other machine, frees nothing here.

**Back up the archive again after such a sync, before you rely on its disk alone.** One sync sends new audio to the archive and then removes it here.
What was new since the last backup of the archive is then on that one disk only. If you put the archive back from the older backup, that audio is
lost.

Audio stays here in these cases:

- No archive was reached, or none is connected. It goes with a later sync that reaches one.
- The copy on the archive is missing or damaged. `sync` lists these samples, and sends the archive a whole copy the next time.
- A sample in a folder that you hold has the same audio.
- A file of the sample had to stay in the folder, as you have edited it or it could not be removed. `status` names it.
- The archive uses the same store folder as this machine. Then nothing is removed at all; see below.
- A damaged copy was replaced by a whole one. It stays below the folder `store` of the library data, with `.damaged-` in its name, and no command
  counts it. You can delete it by hand.

If the disk has no room left at all, `sync` cannot free any either, as it has to write a little first. Free some space in another way, and run it again.

`release` and `hold --only` are refused if a file that would leave was edited and not recorded. Run `sample-library record` first. New files that are
not recorded stay where they are.

`hold` brings back at once what is still in the library data. The rest comes with the next `sync`, from any connected machine that has it. If
something has to be fetched, `hold` names it and ends with exit code 4. Until it has come, `check` ends with 1. It names these samples apart from what
is lost, and says that the next `sync` brings them, if an archive said at the last sync that it has them.

Do not let two libraries share one store folder, for example through a link: a file removed for one would be gone for both. If a sync finds that an
archive that it asks shares the store of this machine, it says so and removes nothing. Keep the library data on a disk of the computer itself, not on
a network share: whether a sync finds that there too was never tried.

#### What status says

First, how many samples this machine does not hold, and how much audio of them still takes up space here, if there is any.

Then what in the folder is not recorded. No sync sends that, and it is not counted among the changes below: run `record`.

Then about the other machines. `status` asks none of them, so it tells what was so at the last sync:

- when each machine was last reached, and what went wrong if the last attempt failed
- "it had received your changes then, but not taken them in": run `sync` there, and it shows them
- how many recorded changes no other machine has yet: `sync` sends them
- which machines have sent changes that are not in this library yet: `sync` takes them in
- of which samples the audio is not here yet
- of which samples no archive is known to have every version, and for which of them a sync here cannot help, as the audio is on another machine. This
  rests on what each archive said at the last sync. It goes by the names and sizes of its files for that. Only its own `check` reads them all
- that there is no archive, if none is known

#### Before you wipe or sell a machine

Bring all that is recorded on it, older versions included, to one that stays. Here that is `studio`. If you have an archive that stays and is in
reach, take that one.

1. On `studio`: `sample-library machine --archive`, if it is not the archive yet. It needs space for every version. If it
   [holds only some folders](#keep-only-some-folders-on-a-machine), this is refused, and the message gives the command for holding everything. Run that
   first.
2. On the machine that goes: `sample-library machine --no-archive`. From then on its `status` counts only what others have.
3. There: `sample-library status`. If it does not list `studio` under "Other machines", run `sample-library connect studio`, for which
   `ssh studio` has to [work from here](#set-up-another-machine). If no machine is connected, nothing is sent, and only `sync` says so.
   If it lists unrecorded files, run `sample-library record`.
4. There: `sample-library sync studio`. It has to end with 0, so not with "Not everything was done" or files left as they were.
5. There: `sample-library status` again. It has to say "Nothing unrecorded.", show `studio` as an archive, and list no changes that no other machine
   has, and no samples of which no archive has every version.
6. On `studio`: `sample-library sync`, then `sample-library check`. The sync may end with 4 only because another machine was not reached or none is connected there, and not because
   what was received from one cannot be merged: that can stand in the same line. `check` has to end with 0.
7. Wipe the machine. Then run `sample-library disconnect <machine>` on each machine that knew it, and connect those that knew only that one to another.

**Do not wipe it as long as one of these steps does not end as it should.** What `check` names may be whole only on the machine that goes, even if
step 4 ended with 0. Do this first:

- Do steps 4 to 6 again. If a stored copy on `studio` was damaged, only its `check` found that out, and the next sync brings a whole one.
- Sync `studio` with the other machines, also with those that were out of reach.
- If present samples are affected, their files in the sample folder of the machine that goes may still be whole. Copy that folder to `studio`, beside
  the library folder and not into it, and [`import`](#an-older-copy) it there. If that asks what to do with some folders, `--leave .` is enough: it
  stores the audio that is missing there and leaves the library as it is. Then run `sync` and `check` on `studio` again: only then do the samples have their files.

If something is still named, keep the machine, or accept that this audio may be lost.

Files of [other programs](#files-of-other-programs), such as `.asd` files with warp markers, and files outside the library folder, such as a
[last copy](#sync) that you moved out of it, are not covered. Copy them yourself.

If the machine that goes [holds only some folders](#keep-only-some-folders-on-a-machine), the steps are the same. They bring over all audio that it
still has. What it does not have any more is on the archive that it was synced with. If that is not `studio`, sync `studio` with it too.

If you keep the machine after all, and it is to be an archive again, run `sample-library machine --archive` on it, and then `sync`.

#### A machine is lost, wiped, restored or refused

- **Lost or sold:** if you still have the machine, first [bring all that is on it to another one](#before-you-wipe-or-sell-a-machine). Otherwise
  what was recorded and synced there is on the others, but older versions only on an archive; the rest is gone.
  If you have a backup of the machine with its library data, restore that, as below. If not, run `sample-library disconnect <machine>` on each
  machine that knew it. Its changes stay in the history. If it was the archive, mark another machine with `machine --archive` and sync;
  versions that only the lost one had are gone, and so are samples that no other machine held.
- **Wiped or set up again, without a backup:** `join` again, as on a new machine. If it held only some folders, name them again with
  `--hold`. It gets a new ID. It often has a new host key too: the others then
  refuse to connect until you have replaced the old key by hand, as the message says. After that, if it answers at the same address, they say so at
  their next `sync` or `connect`, and it takes the place of the old one there. An archive has to be marked with `machine --archive` again.
- **Restored from a backup with its library data:** do not `join`. That makes a new member, without the older versions in the backup. If you did, give
  the config file another name, and go on here. The computer that had this library data before must not be in use any more.
  1. Put the sample folder and its `.library-data` folder side by side again. The place may be another one than before. On a new computer, set up
     SSH as for [another machine](#set-up-another-machine), steps 1 and 2. The machines that connect to it need step 2 in their direction again,
     and have to replace its old host key.
  2. If the config file is gone or the place is another one, run `sample-library init <the restored sample folder>`. It connects to the library and
     changes nothing else.
  3. Run `sync` on another machine that is connected to this one. It says that the restored one lacks changes that it had, sends them, and ends
     with 4. If no machine is connected to this one, leave this step out.
  4. Run `sync` on the restored machine, and once more on the other one.

  If this is the archive, and other machines have let go of audio since that backup, some of it may be gone: `sync` and `check` on the archive name
  the samples. So [back it up](#one-machine-keeps-everything) after each such sync.
- **Restored from a backup of only the sample folder:** there is no library in it. `join` again into a new folder, with `--audio-from` for the
  restored one.
- **Refused:** if the history of a machine is damaged, the others do not take it in, and `sync` gives the reason. Their libraries stay as they
  were. On the machine that is refused, give the config file another name, and join again into a new folder. Then compare the old folder with it:

  ```sh
  sample-library join studio --to ~/Audio/SamplesNew --audio-from ~/Audio/Samples
  sample-library import ~/Audio/Samples --dry-run
  sample-library import ~/Audio/Samples
  ```

  [`import`](#an-older-copy) takes in files, not changes. A new file is added, an edit that was not sent comes beside the sample as
  `kick (other version).wav`, for a moved sample it asks what to do, and a sample whose deletion was not sent is back. Older versions that were not
  sent are only in the old library, so keep the old folder and its library data.

### Conflicts

When machines change the same thing without knowing of one another, there is a conflict. Every version is kept, every
machine shows the same result, and you can go on working. `status` lists every conflict and, for the first of each
kind, the commands that settle it; the others of that kind are settled in the same way. One exception: a sample with a name such as
`desktop.ini` or `Thumbs.db`. Its conflict copy has an ordinary name and cannot get the old one, so see
[Files of other programs](#files-of-other-programs) before you delete either.

| What happened | What you see | How to choose otherwise |
|---|---|---|
| A sample was edited on both machines | One version keeps the name, the other is beside it: `kick.wav` and `kick (conflict 1a2b3c4d).wav` | `rm` the version you do not want; `mv` the other to the name you want |
| A sample was moved to different places | It is in one of them | `mv` it to the other. If another sample or a folder is there by now, `mv` or `rm` that first, or choose a new place, as you must where files of other programs keep the folder |
| Two different samples got the same name, or one got the name of a folder | One keeps the name, the other is renamed: `new (conflict 5e6f7a8b).wav` | `mv` it to a name of your choice |
| The same audio got the same name on both | It is kept once | Nothing to choose |
| A sample was edited, or settled with `resolve`, on one machine and deleted on another | The sample is kept, with the edit if there was one | `rm` it |

Which version keeps the name or the place is arbitrary, and says nothing about which is newer or better. Listen before
you delete one.

Moving, editing or deleting a sample settles the conflicts that this decides, as they are shown, and nothing else moves
because of it. To accept what is shown, use `resolve` with a sample, a folder, or the library folder itself for everything:

```sh
sample-library resolve Drums/kick.wav
sample-library resolve Drums --dry-run
```

`resolve` changes no file. It **cannot be undone**, so it first lists every conflict that it settles, and asks if there
is more than one. The list can hold conflicts outside the path that you gave, if they share a name or a sample with one
inside it. `log` and `show` tell later what was settled. You can still move, rename or delete the samples afterwards.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Error, or `check` found problems (missing, edited or waiting files in the folder do not count, nor does the audio of older versions if other machines are connected and this one is no archive; a damaged list of other machines does, and so does audio that only the next `sync` brings) |
| 2 | The command line was not understood |
| 3 | Confirmation was needed and not given, or `import` needs a choice; nothing changed |
| 4 | Recorded, but some files were left out, kept as they were (one is in the way, locked, in a read-only folder, cannot be read, or has too long a path for this disk), are missing, or only come with the next `sync`; or something failed before the folder was up to date: the message names the cause, and once that is gone, the next change or `sync` finishes it. After `sync` or `join`: not everything was done with every machine, no other machine is connected, audio is missing, or a file was kept. After `import`: not every file in the older copy has its audio in this machine's library, or that could not be found out. `import --dry-run` ends with 0 whatever it finds: go by its closing words, or by `comparison.allHeld` with `--json` |

## Tests

`npm test` runs them all. Those for several machines start an SSH server of their own on this computer, which only this computer can
reach, and need `sshd` and `rsync`. macOS has an rsync of its own, which is not the one that Linux has. The four pairings of the two are
tested only where both are installed. GitHub's machines, which test each push, do not have both, so there these tests are skipped.

`npm run scale`, `npm run scale:merge` and `npm run scale:sync` measure large libraries of invented files. A small one takes about a
minute: `npm run scale:sync -- --count 1000`. See [Scale measurements](docs/scale-results.md).

## For programs

The same operations are exported by the package (`initLibrary`, `joinLibrary`, `openLibrary`); see `src/main.ts`. The package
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
