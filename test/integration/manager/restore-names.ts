/** Restoring records whose names the target disk may take for one, which the library's own disk may not hold. */
import fs from "node:fs"
import path from "node:path"
import {createBlobStore} from "@/manager/blob-store"
import {createCloner} from "@/manager/file-cloner"
import {deviceOf} from "@/manager/files"
import {layoutFor} from "@/manager/layout"
import {restoreRecords, RestoreDeps} from "@/manager/restore"
import {SampleRecord} from "@/manager/types"
import {LibraryLab, runner} from "./library-lab"
import {record} from "./sample-folder"

/** Stores the contents and restores samples with these paths, whether a folder could hold them or not. */
export async function restoreNamed(lab: LibraryLab, contents: Record<string, string>, to: string,
    device: RestoreDeps['deviceOf'] = deviceOf): Promise<{written: number}> {
    const layout = layoutFor(lab.folder)
    const cloner = createCloner(runner, false)
    const store = createBlobStore({dir: layout.store, staging: layout.staging, cloner})
    const records: SampleRecord[] = Object.entries(contents).map(([name, content], index) => record(index, name, content))
    const sources = Object.values(contents).map((content, index) => lab.writeOutside(`named/${index}`, content))
    await store.ingest(sources)
    fs.mkdirSync(path.dirname(to), {recursive: true})
    return restoreRecords(records, to, {layout, store, cloner, runner, deviceOf: device})
}
