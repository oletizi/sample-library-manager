import {BlobStore} from "@/manager/blob-store"
import {DiskFile, hashDiskFiles} from "@/manager/folder-scanner"
import type {FileInTheWay} from "@/manager/library-status"
import {pathKey} from "@/manager/paths"
import {SampleRecord} from "@/manager/types"

/**
 * Notes which files at the path of a sample that is not held have just its audio: to record one under another name would make a second
 * sample of it. Only these files are read, and only if the size is right. The stored copy is read too: if it is missing or damaged,
 * the file may be the only sound one.
 */
export async function withSameAudio(folder: string, files: readonly FileInTheWay[], onDisk: readonly DiskFile[],
    live: readonly SampleRecord[], store: Pick<BlobStore, 'verify'>): Promise<readonly FileInTheWay[]> {
    if (!files.some(({notHeld}) => notHeld)) {
        return files
    }
    const [byPath, byKey] = [new Map(onDisk.map(file => [file.path, file])), new Map(live.map(record => [pathKey(record.path), record]))]
    const likely = files.flatMap(({path, notHeld}) => {
        const [file, record] = [byPath.get(path), byKey.get(pathKey(path))]
        return notHeld && file && record && file.size === record.content.size ? [{path, file, content: record.content}] : []
    })
    const hashes = await hashDiskFiles(folder, likely.map(({file}) => file))
    const same = new Map<string, NonNullable<FileInTheWay['sameAudio']>>()
    for (const [index, {path, content}] of likely.entries()) {
        if (hashes[index] === content.hash) {
            same.set(path, await store.verify(content.hash) ? 'stored' : 'not sound')
        }
    }
    return files.map(file => {
        const sameAudio = same.get(file.path)
        return sameAudio === undefined ? file : {...file, sameAudio}
    })
}
