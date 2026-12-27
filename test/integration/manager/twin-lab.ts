/** Two machines with one library: the second begins with a copy of the first one's folder and data. */
import {execFileSync} from "node:child_process"
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {conflictName} from "@/manager/merge/conflict-names"
import {LibraryDeps, MergeResult} from "@/manager/sample-library"
import {ChangeId} from "@/manager/types"
import {carryOut, Contents, createLibraryLab, hashes, LibraryLab, listed} from "./library-lab"
import {hashOf} from "./sample-folder"

export const journalOf = (lab: LibraryLab): string => path.join(lab.data, 'journal')
export const stateOf = (lab: LibraryLab): string => path.join(lab.data, 'folder-state')
export const noteOf = (lab: LibraryLab): string => path.join(lab.data, 'recorded-files')

function readMachine(lab: LibraryLab): object & {id: string} {
    const machine: unknown = JSON.parse(fs.readFileSync(path.join(lab.data, 'machine.json'), 'utf8'))
    if (typeof machine !== 'object' || machine === null || !('id' in machine) || typeof machine.id !== 'string') {
        throw new Error('The machine file has no ID')
    }
    return {...machine, id: machine.id}
}

export const machineOf = (lab: LibraryLab): string => readMachine(lab).id

/**
 * A machine with an ID of its own, whose folder and data are copies of another's. Neither journal waits for the disk
 * from here on, which takes most of the time and shows nothing where no power is cut.
 */
export function createTwin(lab: LibraryLab, name = 'laptop'): LibraryLab {
    const twin = createLibraryLab(path.basename(lab.folder))
    execFileSync('git', [`--git-dir=${journalOf(lab)}`, 'config', 'core.fsync', 'none'])
    for (const [from, to] of [[lab.folder, twin.folder], [lab.data, twin.data]]) {
        fs.cpSync(from, to, {recursive: true, preserveTimestamps: true})
    }
    fs.writeFileSync(path.join(twin.data, 'machine.json'),
        `${JSON.stringify({...readMachine(twin), id: randomUUID(), name})}\n`)
    return twin
}

/** Copies the audio that one machine has and the other lacks, as `sync` will. */
export function deliver(from: LibraryLab, to: LibraryLab): void {
    fs.cpSync(path.join(from.data, 'store'), path.join(to.data, 'store'), {recursive: true, force: false})
}

/** Merges what the other machine has recorded, without its audio. */
export async function mergeOnly(to: LibraryLab, from: LibraryLab, deps?: Partial<LibraryDeps>): Promise<MergeResult> {
    return (await to.open(deps)).mergeFrom(journalOf(from), machineOf(from))
}

/** Brings the audio, then merges. */
export async function pull(to: LibraryLab, from: LibraryLab, deps?: Partial<LibraryDeps>): Promise<MergeResult> {
    deliver(from, to)
    return mergeOnly(to, from, deps)
}

/** Records new audio for one sample. */
export async function edit(lab: LibraryLab, name: string, content: string): Promise<ChangeId> {
    lab.write(name, content)
    return (await carryOut(await lab.open(), {kind: 'record', paths: [name]})).change
}

/** The contents in the order in which a conflict shows them: the first keeps the name. */
export function inHashOrder(...contents: readonly string[]): string[] {
    return [...contents].sort((a, b) => hashOf(a) < hashOf(b) ? -1 : 1)
}

/** The name of the copy that shows a content of a sample beside it. */
export function copyName(name: string, content: string): string {
    return conflictName(name, hashOf(content).slice(0, 8))
}

export const CLEAN = {missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []}

/** Each folder holds what its library lists, which is this, and nothing is left to do. */
export async function expectBoth(labs: readonly LibraryLab[], files: Contents): Promise<void> {
    for (const lab of labs) {
        const library = await lab.open()
        expect(lab.snapshot()).toEqual(files)
        expect(await listed(library)).toEqual(hashes(files))
        expect(await library.status()).toMatchObject({pending: false, waiting: [], lastCopies: [], scan: CLEAN})
    }
}
