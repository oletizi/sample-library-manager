/** A temporary sample folder with its store, for the tests of scanning and projecting. */
import {createHash} from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {BlobStore, createBlobStore} from "@/manager/blob-store"
import {createCloner, FileCloner} from "@/manager/file-cloner"
import {FolderEntry, FolderState} from "@/manager/folder-state"
import {createCommandRunner} from "@/manager/process"
import {createProjector, Projection, StepListener} from "@/manager/projector"
import {RecordedFiles} from "@/manager/recorded-files"
import {ContentHash, LibraryPath, SampleRecord} from "@/manager/types"

export const HEAD_1 = '1'.repeat(40)
export const HEAD_2 = '2'.repeat(40)

export function hashOf(content: string): ContentHash {
    return createHash('sha256').update(content).digest('hex')
}

/** The same number always gives the same id. */
export function idOf(number: number): string {
    return `00000000-0000-4000-8000-${`${number}`.padStart(12, '0')}`
}

export function record(number: number, at: LibraryPath, content: string, deleted = false): SampleRecord {
    return {id: idOf(number), path: at, content: {hash: hashOf(content), size: Buffer.byteLength(content)}, deleted}
}

const MADE_AT = new Date('2026-01-01T00:00:00Z')

export interface SampleFolder {
    readonly root: string
    readonly folder: string
    readonly aside: string
    readonly staging: string
    readonly store: BlobStore
    /** Whether the disk treats names as different that differ only in letter case. */
    readonly caseSensitive: boolean
    /** Puts content into the store. */
    ingest(...contents: string[]): Promise<void>
    write(name: string, content: string): void
    /** Changes a file but keeps its time, and its size too if the content is as long. */
    editSecretly(name: string, content: string): void
    read(name: string): string
    has(name: string): boolean
    /** Every file in the folder with its content. */
    contents(): Record<string, string>
    /** Files taken out of the sample folder that are still in the aside folder. */
    asideFiles(): string[]
    /** Writes and stores the files of the records, and returns the state the tool would have saved. */
    given(records: readonly SampleRecord[], contentOf: Record<LibraryPath, string>): Promise<FolderState>
    project(head: string, records: readonly SampleRecord[], state: FolderState,
        options?: {onStep?: StepListener; recorded?: RecordedFiles}): Promise<Projection>
    remove(): void
}

function filesBelow(dir: string): string[] {
    if (!fs.existsSync(dir)) {
        return []
    }
    return fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry =>
        entry.isDirectory() ? filesBelow(path.join(dir, entry.name)) : [path.join(dir, entry.name)])
}

export function createSampleFolder(
    cloner: FileCloner = createCloner(createCommandRunner(), false)): SampleFolder {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-'))
    const at = (name: string): string => path.join(root, name)
    const folder = at('Samples')
    const aside = at('aside')
    const staging = at('staging')
    fs.mkdirSync(folder)
    fs.writeFileSync(at('probe'), '')
    const caseSensitive = !fs.existsSync(at('PROBE'))
    const store = createBlobStore({dir: at('store'), staging, cloner})
    const inFolder = (name: string): string => path.join(folder, name)

    function write(name: string, content: string): void {
        fs.mkdirSync(path.dirname(inFolder(name)), {recursive: true})
        fs.writeFileSync(inFolder(name), content)
    }

    async function ingest(...contents: string[]): Promise<void> {
        const dir = fs.mkdtempSync(at('sources-'))
        const files = contents.map((content, index) => {
            const file = path.join(dir, `${index}`)
            fs.writeFileSync(file, content)
            return file
        })
        await store.ingest(files)
    }

    async function given(
        records: readonly SampleRecord[], contentOf: Record<LibraryPath, string>): Promise<FolderState> {
        await ingest(...Object.values(contentOf))
        const entries = new Map<LibraryPath, FolderEntry>()
        for (const {id, path: name, content} of records) {
            write(name, contentOf[name])
            fs.utimesSync(inFolder(name), MADE_AT, MADE_AT)
            const {size, mtimeMs} = fs.statSync(inFolder(name))
            entries.set(name, {id, hash: content.hash, size, mtimeMs})
        }
        return {applied: HEAD_1, entries}
    }

    return {
        root, folder, aside, staging, store, caseSensitive, ingest, write, given,
        editSecretly: (name, content) => {
            fs.writeFileSync(inFolder(name), content)
            fs.utimesSync(inFolder(name), MADE_AT, MADE_AT)
        },
        read: name => fs.readFileSync(inFolder(name), 'utf8'),
        has: name => fs.existsSync(inFolder(name)),
        contents: () => Object.fromEntries(filesBelow(folder).sort()
            .map(file => [path.relative(folder, file).normalize('NFC'), fs.readFileSync(file, 'utf8')])),
        asideFiles: () => filesBelow(aside).filter(file => /^[^/]+\/taken\/[0-9]+\/[0-9]+$/.test(path.relative(aside, file))),
        project: (head, records, state, options = {}) =>
            createProjector({folder, aside, staging, store, cloner, onStep: options.onStep})
                .project(head, records, state, options.recorded),
        remove: () => fs.rmSync(root, {recursive: true, force: true}),
    }
}
