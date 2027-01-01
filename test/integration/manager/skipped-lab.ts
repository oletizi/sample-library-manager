/** Files that other programs leave beside samples, and samples with such names, as only another version of the program records them. */
import {openParts} from "@/manager/library-parts"
import {settleChange} from "@/manager/merge/settle"
import {ChangeId, LibraryPath} from "@/manager/types"
import {Contents, LibraryLab, runner} from "./library-lab"

/** One of each kind, in a folder of samples called Drums. */
export const LEFT: Contents = {
    'Drums/kick.wav.asd': 'warp', 'Drums/._kick.wav': 'attributes', 'Drums/Thumbs.db': 'pictures',
    'Drums/Ableton Project Info/Project8_1.cfg': 'project', 'Drums/PAResources/image/a.png': 'artwork', 'Drums/PAResources/b.meta': 'database',
}
export const LEFT_COUNT = Object.keys(LEFT).length

export const putIn = (lab: Pick<LibraryLab, 'write'>, files: Contents = LEFT): void =>
    Object.entries(files).forEach(([name, content]) => lab.write(name, content))

/** Records in the journal alone that a sample is at another path, as a program with another list may. The folder has yet to follow. */
export async function recordAs(lab: Pick<LibraryLab, 'folder'>, from: LibraryPath, to: LibraryPath): Promise<ChangeId> {
    const {journal, machine} = await openParts(lab.folder, runner, () => new Date())
    const head = await journal.head()
    const records = await journal.records(head)
    const sample = [...records.values()].find(({path, deleted}) => path === from && !deleted)
    if (!sample) {
        throw new Error(`There is no sample at ${from}`)
    }
    const shown = settleChange({records, conflicts: await journal.conflicts(head)}, [{...sample, path: to}])
    return journal.commit(head,
        {version: 1, kind: 'move', machine: machine.id, summary: `Move ${from} to ${to}`, moved: {from, to}}, shown)
}
