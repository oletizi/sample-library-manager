import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {createSourceCloner, FileCloner} from "@/manager/file-cloner"

interface Pair {
    readonly from: string
    readonly to: string
}

let staging: string
beforeEach(() => staging = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-')))
afterEach(() => fs.rmSync(staging, {recursive: true}))

function recording(sharesBlocks: boolean, copied: string[], failure?: Error): FileCloner {
    return {
        sharesBlocks,
        clone: async (pairs: readonly Pair[]) => {
            if (failure) {
                throw failure
            }
            pairs.forEach(({from}) => copied.push(from))
        },
    }
}

const deviceOf = async (file: string): Promise<number> => file.startsWith('/stick/') ? 2 : 1
const pairs = ['/disk/a', '/stick/b', '/disk/c'].map(from => ({from, to: `/disk/to${from}`}))

test('files on another disk are copied in full, those on the same disk share blocks', async () => {
    const shared: string[] = []
    const full: string[] = []
    const cloner = createSourceCloner({within: recording(true, shared), across: recording(false, full), deviceOf})
    await cloner.clone(pairs, staging)
    expect({shared, full}).toEqual({shared: ['/disk/a', '/disk/c'], full: ['/stick/b']})
    expect(cloner.sharesBlocks).toBe(true)
})

test('a failure to share within the disk is not made up for by a full copy', async () => {
    const full: string[] = []
    const cloner = createSourceCloner(
        {within: recording(true, [], new Error('clonefile failed')), across: recording(false, full), deviceOf})
    await expect(cloner.clone(pairs.filter(({from}) => from.startsWith('/disk/')), staging))
        .rejects.toThrow('clonefile failed')
    expect(full).toEqual([])
})
