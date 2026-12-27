/** Measuring whether copies on a disk share their blocks. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {measureSharing, probeBlockSharing} from "@/manager/file-cloner"
import {CommandRunner} from "@/manager/process"
import {runner, takingSpace} from "./library-lab"

const macOnly = process.platform === 'darwin' ? test : test.skip

let dir: string
beforeEach(() => dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-test-')))
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}))

/** Answers the measurements in turn and counts them. */
async function decide(shared: readonly boolean[]): Promise<{answer: boolean; measured: number}> {
    let measured = 0
    const answer = await measureSharing(async () => shared[measured++])
    return {answer, measured}
}

const no = false
const yes = true

test('two measurements that show sharing are enough', async () => {
    expect(await decide([yes, yes])).toEqual({answer: true, measured: 2})
    expect(await decide([no, yes, no, no, no, no, yes])).toEqual({answer: true, measured: 7})
})

test('only seven measurements without two that show sharing say no', async () => {
    expect(await decide([no, no, no, no, no, no, no])).toEqual({answer: false, measured: 7})
    expect(await decide([no, no, no, yes, no, no, no])).toEqual({answer: false, measured: 7})
})

/** Removes everything in the folder, as the sweep of another process does, before or after one copy. */
function sweeping(copy: number, when: 'before' | 'after', counted: {copies: number}): CommandRunner {
    const sweep = (): void => fs.readdirSync(dir).forEach(name => fs.rmSync(path.join(dir, name), {force: true}))
    return {
        run: async (command, args, options) => {
            const isThisCopy = command.endsWith('cp') && ++counted.copies === copy
            if (isThisCopy && when === 'before') {
                sweep()
            }
            const result = await runner.run(command, args, options)
            if (isThisCopy && when === 'after') {
                sweep()
            }
            return result
        },
    }
}

test('measures again if its files are removed before a copy', async () => {
    const usual = await probeBlockSharing(runner, dir)
    const counted = {copies: 0}
    expect(await probeBlockSharing(sweeping(1, 'before', counted), dir)).toBe(usual)
    expect(counted.copies).toBeGreaterThan(1)
    expect(fs.readdirSync(dir)).toEqual([])
})

macOnly('does not count a measurement during which its files were removed', async () => {
    const counted = {copies: 0}
    expect(await probeBlockSharing(sweeping(3, 'after', counted), dir, takingSpace())).toBe(false)
    expect(counted.copies).toBe(10)
    expect(fs.readdirSync(dir)).toEqual([])
})
