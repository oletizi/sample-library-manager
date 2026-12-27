import fs from "node:fs"
import path from "node:path"
import {createFolderWriter, recoveredName} from "@/manager/folder-writer"
import {isRecordablePath} from "@/manager/record"
import {createSampleFolder, SampleFolder} from "./sample-folder"

let lab: SampleFolder

beforeEach(() => {
    lab = createSampleFolder()
})

afterEach(() => lab.remove())

test('removes a folder that is listed in two spellings', async () => {
    fs.mkdirSync(path.join(lab.folder, 'x/C/d'), {recursive: true})
    await createFolderWriter(lab.folder).removeEmpty(['x/C/d', 'x/C', 'x/c', 'x/c/d'], new Set())
    expect(fs.readdirSync(lab.folder)).toEqual([])
})

test('names a recovered file, shortening the name if it has to', () => {
    expect(recoveredName('k.wav', 1)).toBe('k (recovered).wav')
    expect(recoveredName('no extension', 2)).toBe('no extension (recovered 2)')
    expect(recoveredName(`${'n'.repeat(251)}.wav`, 12)).toBe(`${'n'.repeat(236)} (recovered 12).wav`)
    // Each of these takes 8 bytes and must stay whole; a long ending is no extension.
    const thumb = '\u{1F44D}\u{1F3FD}'
    expect(recoveredName(`${thumb.repeat(31)}.wav`, 1)).toBe(`${thumb.repeat(29)} (recovered).wav`)
    expect(Buffer.byteLength(recoveredName(`a.${'x'.repeat(250)}`, 1))).toBe(255)
    // Counted as the library counts, or the file could never be recorded.
    expect(isRecordablePath(recoveredName(`${'\u00e9'.repeat(120)}.wav`, 1))).toBe(true)
})
