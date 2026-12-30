/** Whether the store has the audio that a change needs. */
import {BlobStore} from "@/manager/blob-store"
import {ManagerError} from "@/manager/errors"
import {mapLimited} from "@/manager/files"
import {samples} from "@/manager/planner"
import {checkOnce} from "@/manager/projector"
import {ContentHash, LibraryPath, SampleDelta, SampleId, SampleRecord} from "@/manager/types"

const FILES_AT_ONCE = 8

/** Refuses a change that needs audio of these samples. On most machines the audio of older versions was never there, which is no fault. */
function requireAudio(missing: readonly LibraryPath[], damaged: readonly LibraryPath[]): void {
    const of = (names: readonly LibraryPath[]): string => `${samples(names.length)}, such as ${JSON.stringify(names[0])}`
    const reasons = [
        ...missing.length === 0 ? [] : [`This needs audio that is not on this machine, of ${of(missing)}`],
        ...damaged.length === 0 ? [] : [`This needs stored audio that is damaged, of ${of(damaged)}. First have all damage found with: `
            + 'sample-library check'],
    ]
    if (reasons.length > 0) {
        throw new ManagerError('MISSING_CONTENT', `${reasons.join('. ')}. If another machine has it, this fetches it: sample-library sync `
            + '--all-versions. Then type the command again', [...missing, ...damaged])
    }
}

/** Refuses a record without sound audio, which is read for that. Gives what was read. */
export async function requireContent(store: BlobStore, records: ReadonlyMap<SampleId, SampleRecord>,
    deltas: readonly SampleDelta[]): Promise<readonly ContentHash[]> {
    const needed = deltas.map(({after}) => after).filter(({id, content, deleted}) => {
        const current = records.get(id)
        return !current || current.content.hash !== content.hash || (current.deleted && !deleted)
    })
    const isSound = checkOnce(store)
    const found = await mapLimited(needed, FILES_AT_ONCE, async ({content}) =>
        !await store.holds(content) ? 'missing' : await isSound(content.hash) ? 'sound' : 'damaged')
    const pathsOf = (what: typeof found[number]): readonly LibraryPath[] =>
        needed.filter((_, index) => found[index] === what).map(record => record.path)
    requireAudio(pathsOf('missing'), pathsOf('damaged'))
    return needed.map(({content}) => content.hash)
}
