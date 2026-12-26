import {readFile, unlink} from "node:fs/promises"
import path from "node:path"
import {errorCode, flushPath, replaceFile} from "@/manager/files"
import {ChangeId, Content, ContentHash, Ingest, LibraryPath} from "@/manager/types"

/**
 * The files of the sample folder that a change has recorded, by the path each has on disk, in NFC, with the
 * content that was recorded from exactly that file. Another file with the same content is not recorded by it.
 */
export type RecordedFiles = ReadonlyMap<LibraryPath, ContentHash>

export const NOTHING_RECORDED: RecordedFiles = new Map()

/** Which of the sources are files in the sample folder, given the contents that were stored from them. */
export function recordedFrom(folder: string, ingests: readonly Ingest[], contents: readonly Content[]): RecordedFiles {
    const found = new Map<LibraryPath, ContentHash>()
    ingests.forEach(({source}, index) => {
        const name = path.relative(folder, source)
        if (name !== '..' && !name.startsWith(`..${path.sep}`) && !path.isAbsolute(name)) {
            found.set(name.normalize('NFC'), contents[index].hash)
        }
    })
    return found
}

/*
 * The note tells the same after an interruption. It is written before a change or a merge is committed, with the head
 * that this follows and that the folder is at, and removed when the folder's state is saved.
 */

/** What is known of the change after `from`. A merge records no files. */
export interface RecordingNote {
    readonly from: ChangeId
    readonly files: RecordedFiles
}

interface Note {
    readonly version: 1
    readonly from: ChangeId
    readonly files: readonly (readonly [LibraryPath, ContentHash])[]
}

function isNote(value: unknown): value is Note {
    return typeof value === 'object' && value !== null
        && 'version' in value && value.version === 1
        && 'from' in value && typeof value.from === 'string'
        && 'files' in value && Array.isArray(value.files)
        && value.files.every(item => Array.isArray(item) && item.length === 2
            && typeof item[0] === 'string' && typeof item[1] === 'string')
}

/** Removes the note, if there is one. When it returns, it cannot come back after a power cut. */
export async function dropNote(file: string): Promise<void> {
    try {
        await unlink(file)
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return
        }
        throw e
    }
    await flushPath(path.dirname(file))
}

/** Notes the files for the change that is about to follow `from`. When it returns, the note is on the disk. */
export async function writeNote(file: string, from: ChangeId, files: RecordedFiles): Promise<void> {
    const note: Note = {version: 1, from, files: [...files]}
    await replaceFile(file, handle => handle.writeFile(`${JSON.stringify(note)}\n`))
}

/** Null if there is no sound note, so that nothing is known. */
export async function readNote(file: string): Promise<RecordingNote | null> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return null
        }
        throw e
    }
    let note: unknown
    try {
        note = JSON.parse(text)
    } catch {
        return null
    }
    return isNote(note) ? {from: note.from, files: new Map(note.files)} : null
}
