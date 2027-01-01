/** Room for what a change puts into the sample folder. It is asked for before the change is recorded, as afterwards every other one has to finish it first. */
import {BlobStore} from "@/manager/blob-store"
import {FreeBytes} from "@/manager/file-cloner"
import {mapLimited} from "@/manager/files"
import {listFolder, locate} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {Layout} from "@/manager/layout"
import {pathKey} from "@/manager/paths"
import {sizeText} from "@/manager/sizes"
import {followedIn} from "@/manager/skipped-files"
import {requireFree} from "@/manager/sync/audio-transfer"
import {Plan, SampleId, SampleRecord} from "@/manager/types"
import {hiddenBy} from "@/manager/unreadable"

type Records = ReadonlyMap<SampleId, SampleRecord>

const FILES_AT_ONCE = 8

export interface RoomDeps {
    readonly layout: Layout
    readonly store: Pick<BlobStore, 'holds'>
    readonly sharesBlocks: boolean
    readonly freeBytes: FreeBytes
}

/** The samples that get a file from the store when the folder next follows the journal, if these are to be in it. */
async function toBePlaced(here: Records, {entries}: FolderState, {layout: {folder}, store}: RoomDeps): Promise<readonly SampleRecord[]> {
    const {files, unreadable} = await listFolder(folder, followedIn(entries, here))
    const tracked = locate(files, entries.keys())
    const ours = new Set(tracked.values())
    // It is the sample already, or in its way.
    const taken = new Set(files.filter(file => !ours.has(file)).map(file => pathKey(file.path)))
    const isHidden = hiddenBy(unreadable)
    const shown = new Set([...entries].filter(([name]) => tracked.has(name) || isHidden(name)).map(([, {id, hash}]) => `${id} ${hash}`))
    const lacking = [...here.values()].filter(({id, path: name, content}) =>
        !shown.has(`${id} ${content.hash}`) && !taken.has(pathKey(name)) && !isHidden(name))
    const isStored = await mapLimited(lacking, FILES_AT_ONCE, ({content}) => store.holds(content))
    return lacking.filter((_, index) => isStored[index])
}

/**
 * NO_SPACE if the disk would keep less than 1 GiB. `before` and `after` are what belongs here without and with the change. One that
 * itself puts nothing into the folder is never refused, so that there is always a way to make room. The audio that a plan takes in
 * is not counted.
 */
export async function requireRoomToPlace({operation, here: {leaving}}: Plan, before: Records, after: Records, state: FolderState,
    deps: RoomDeps): Promise<void> {
    if (deps.sharesBlocks || [...after].every(([id, {content}]) => before.get(id)?.content.hash === content.hash)) {
        return
    }
    const placed = await toBePlaced(after, state, deps)
    if (placed.every(({id, content}) => before.get(id)?.content.hash === content.hash)) {
        return
    }
    const needed = placed.reduce((sum, {content}) => sum + content.size, 0)
    // All new files are written before the first one leaves.
    const hint = operation.kind === 'hold' && leaving > 0 ? '. What leaves the folder makes room only after that, so release it first' : ''
    requireFree({name: 'this machine', freeBytes: await deps.freeBytes(deps.layout.data)}, needed,
        `the files that come into its sample folder need ${sizeText(needed)}`, `Nothing was changed${hint}`)
}
