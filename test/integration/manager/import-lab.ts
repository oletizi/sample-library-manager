/** An older copy of the samples beside a library, for the tests of `import`. */
import fs from "node:fs"
import path from "node:path"
import {ApplyResult, SampleLibrary} from "@/manager/sample-library"
import {Comparison, FolderChoice, ImportChoice, LibraryPath, Operation, Plan} from "@/manager/types"
import {carryOut, Contents, LibraryLab} from "./library-lab"
import {hashOf} from "./sample-folder"

/** Writes the files into a folder outside the library, and gives that. */
export function oldFolder(lab: LibraryLab, files: Contents, name = 'old'): string {
    const folder = path.join(lab.root, 'outside', name)
    fs.mkdirSync(folder, {recursive: true})
    Object.entries(files).forEach(([file, content]) => lab.writeOutside(path.join(name, file), content))
    return folder
}

export const choose = (choice: ImportChoice, ...folders: LibraryPath[]): FolderChoice[] => folders.map(folder => ({folder, choice}))

export const importOf = (source: string, ...choices: readonly FolderChoice[]): Operation => ({kind: 'import', source, choices})

export function comparisonOf({comparison}: Pick<Plan | ApplyResult, 'comparison'>): Comparison {
    if (comparison === null) {
        throw new Error('There is no comparison')
    }
    return comparison
}

export const compare = async (library: SampleLibrary, source: string, ...choices: readonly FolderChoice[]): Promise<Comparison> =>
    comparisonOf(await library.plan(importOf(source, ...choices)))

export const bringIn = (library: SampleLibrary, source: string, ...choices: readonly FolderChoice[]): Promise<ApplyResult> =>
    carryOut(library, importOf(source, ...choices))

export function storedFile(lab: Pick<LibraryLab, 'data'>, content: string): string {
    return path.join(lab.data, 'store', hashOf(content).slice(0, 2), hashOf(content))
}

/** Takes the audio away that the journal knows, as on a machine that never had it. */
export const forget = (lab: Pick<LibraryLab, 'data'>, ...contents: readonly string[]): void =>
    contents.forEach(content => fs.rmSync(storedFile(lab, content), {force: true}))

/** Damages a stored copy but keeps its size. */
export function damage(lab: Pick<LibraryLab, 'data'>, content: string): void {
    const file = storedFile(lab, content)
    fs.chmodSync(file, 0o644)
    fs.writeFileSync(file, '?'.repeat(content.length))
}

/** Changes a file but keeps its size and date. */
export function alterSecretly(file: string, content: string): void {
    const {size, atime, mtime} = fs.statSync(file)
    if (size !== Buffer.byteLength(content)) {
        throw new Error('The new content must be as long as the old one')
    }
    fs.writeFileSync(file, content)
    fs.utimesSync(file, atime, mtime)
}
