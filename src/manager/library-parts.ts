/** What a library on this machine consists of, opened for whoever works with it. */
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {createCloner, createSourceCloner, FileCloner} from "@/manager/file-cloner"
import {deviceOf} from "@/manager/files"
import {Journal, openJournal} from "@/manager/journal/git-journal"
import {findFolder, Layout, requireLibrary} from "@/manager/layout"
import {loadMachine, MachineFile} from "@/manager/machine-file"
import {CommandRunner} from "@/manager/process"

export interface LibraryParts {
    readonly layout: Layout
    readonly machine: MachineFile
    readonly journal: Journal
    readonly store: BlobStore
    /** Copies within the library's disk. */
    readonly cloner: FileCloner
}

/** Changes nothing, and takes no lock. */
export async function openParts(folder: string, runner: CommandRunner, now: () => Date): Promise<LibraryParts> {
    const layout = await findFolder(folder)
    await requireLibrary(layout)
    const machine = await loadMachine(layout.machine)
    const journal = await openJournal(runner, layout.journal, machine, now)
    const cloner = createCloner(runner, machine.sharesBlocks)
    const sources = createSourceCloner({within: cloner, across: createCloner(runner, false), deviceOf})
    const store = createBlobStore({dir: layout.store, staging: layout.staging, cloner: sources})
    return {layout, machine, journal, store, cloner}
}
