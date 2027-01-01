/** What the tests of `hold` and `release` have in common. */
import {existsSync, readdirSync} from "node:fs"
import path from "node:path"
import {SampleLibrary} from "@/manager/sample-library"
import {LibraryPath, Operation} from "@/manager/types"
import {LibraryLab} from "./library-lab"

export const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
/** What is left of them once Drums is released. */
export const BASS = {'Bass/sub.wav': 'sub'}

export const release = (...folders: LibraryPath[]): Operation => ({kind: 'release', folders})
export const hold = (...folders: LibraryPath[]): Operation => ({kind: 'hold', folders, only: false})
export const holdOnly = (...folders: LibraryPath[]): Operation => ({kind: 'hold', folders, only: true})

export const RELEASED_DRUMS = [{folder: 'Drums', held: false}]

/** The hashes in the store. */
export const storeOf = (lab: LibraryLab): string[] => readdirSync(path.join(lab.data, 'store'), {recursive: true, encoding: 'utf8'})
    .map(name => path.basename(name)).filter(name => name.length === 64).sort()

/** The paths that `list` says belong here, and those that it says do not. */
export async function parted(library: SampleLibrary): Promise<{here: LibraryPath[]; away: LibraryPath[]}> {
    const samples = await library.list()
    const pathsOf = (held: boolean): LibraryPath[] => samples.filter(sample => sample.held === held).map(sample => sample.path)
    return {here: pathsOf(true), away: pathsOf(false)}
}

export const isThere = (lab: LibraryLab, name: string): boolean => existsSync(path.join(lab.folder, name))
