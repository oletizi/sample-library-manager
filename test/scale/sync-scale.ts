/**
 * Measures syncing between two invented machines on this computer, never a real library:
 *
 *     npm run scale:sync -- [--count 20000] [--dir <parent folder>] [--seed 1] [--part <one part>]
 *
 * With `--count 1000` it takes about a minute. It needs sshd, which it runs itself on loopback, with keys of its own.
 *
 * The parts are `sync` (two machines with files), `history` (joining a library of which nobody has the audio) and `join`
 * (joining with real files, with and without an older copy). With one part at a time, the memory is that of this part alone.
 *
 * Results are printed as `npm run scale` does. All of it happens in a new folder, which is removed at the end.
 */
import os from "node:os"
import path from "node:path"
import {createCommandRunner} from "@/main"
import {watchGitMemory, watchOtherMachines} from "./git-memory"
import {FILE_SIZE} from "./invented"
import {createMachines} from "./machines"
import {createReport, PROGRAM_MEMORY} from "./report"
import {Options, runScript} from "./script"
import {measureHistory, measureJoin} from "./sync-join"
import {measureSync} from "./sync-pair"

/** For the journals and the rest, for each sample. */
const JOURNAL_BYTES = 10_000
const SPARE_BYTES = 1e9

const PARTS = {sync: measureSync, history: measureHistory, join: measureJoin}

async function measure(root: string, options: Options): Promise<void> {
    const gauges = [watchGitMemory(path.join(root, 'git-memory')), watchOtherMachines(path.join(root, 'other-memory'), root)]
    const report = createReport([PROGRAM_MEMORY, ...gauges])
    process.stdout.write(`\n${options.count} samples. Seed ${options.seed}. Node ${process.versions.node}, ${process.platform}. `
        + `Load average at the start: ${os.loadavg().map(load => load.toFixed(2)).join(', ')}.\n\n`)
    const machines = await createMachines(root, createCommandRunner())
    try {
        report.begin()
        for (const [name, part] of Object.entries(PARTS)) {
            if (options.part === undefined || options.part === name) {
                await part(machines, options, report)
            }
        }
    } finally {
        await machines.stop()
        gauges.forEach(gauge => gauge.stop())
    }
    report.finish()
}

void runScript({
    script: __filename, args: process.argv.slice(2), parts: Object.keys(PARTS), measure,
    neededBytes: count => count * (6 * FILE_SIZE + 6 * JOURNAL_BYTES) + SPARE_BYTES,
})
