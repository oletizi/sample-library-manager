/** Three adoptions of one folder at once, each stopped just where the others are in its way. */
import {createHash} from "node:crypto"
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {createBlobStore} from "@/manager/blob-store"
import {createCloner, FileCloner} from "@/manager/file-cloner"
import {createCommandRunner} from "@/manager/process"

const cloner = createCloner(createCommandRunner(), false)
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A moment that a test waits for. */
function moment(): {reached: Promise<void>; reach: () => void} {
    let tell = (): void => undefined
    const reached = new Promise<void>(resolve => tell = resolve)
    return {reached, reach: () => tell()}
}

let root: string
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'adoption-'))
})
afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(root, {recursive: true, force: true})
})

test('one that is listing the folder while the first finishes and the second makes it anew does not fail', async () => {
    const [dir, staging, incoming] = ['store', 'staging', 'incoming'].map(name => path.join(root, name))
    const hashes = ['one', 'two', 'three'].map(text => {
        const file = path.join(incoming, sha256(text).slice(0, 2), sha256(text))
        fs.mkdirSync(path.dirname(file), {recursive: true})
        fs.writeFileSync(file, text)
        return path.basename(file)
    })
    const adoptWith = (clone: FileCloner['clone'] = cloner.clone) =>
        createBlobStore({dir, staging, cloner: {sharesBlocks: false, clone}}).adopt(incoming)

    // The second has listed the folder, and copies only after the first has finished.
    const [listed, firstIsDone, madeAnew, thirdIsDone] = [moment(), moment(), moment(), moment()]
    const second = adoptWith(async (pairs, stagingDir) => {
        listed.reach()
        await firstIsDone.reached
        await fsPromises.mkdir(stagingDir, {recursive: true})
        madeAnew.reach()
        await thirdIsDone.reached
        await cloner.clone(pairs, stagingDir)
    })
    await listed.reached

    // The third is about to open the first folder that it has seen in there.
    const chmod = fsPromises.chmod
    let isFirst = true
    jest.spyOn(fsPromises, 'chmod').mockImplementation(async (file, mode) => {
        if (isFirst && /incoming\.adopting-[^/]*\/[0-9a-f]{2}$/.test(String(file))) {
            isFirst = false
            expect((await adoptWith()).adopted).toHaveLength(3)
            firstIsDone.reach()
            await madeAnew.reached
        }
        return chmod(file, mode)
    })
    const third = await adoptWith().finally(() => thirdIsDone.reach())

    expect(isFirst).toBe(false)
    expect([third, await second]).toEqual([{adopted: [], refused: []}, {adopted: [], refused: []}])
    expect(await createBlobStore({dir, staging, cloner}).confirm(hashes)).toEqual(hashes)
    expect(fs.readdirSync(root)).toEqual(['store'])
})
