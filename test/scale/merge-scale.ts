/**
 * Measures merging on invented samples, never a real library:
 *
 *     npm run scale:merge -- [--count 20000] [--dir <parent folder>] [--seed 1] [--part <one part>]
 *
 * The parts are `merge` (two machines that changed one library, without files), `one-way` (a history of many merges that
 * never went back) and `library` (one with files). With one part at a time, the memory is that of this part alone.
 *
 * Results are printed as `npm run scale` does. All of it happens in a new folder, which is removed at the end.
 */
import os from "node:os"
import path from "node:path"
import {createCommandRunner} from "@/main"
import {watchGitMemory} from "./git-memory"
import {FILE_SIZE} from "./invented"
import {measureMerge, measureOneWay} from "./merge-journals"
import {measureLibrary} from "./merge-library"
import {createReport, PROGRAM_MEMORY} from "./report"
import {Options, runScript} from "./script"

/** For the copies of a journal and the rest, for each sample. */
const JOURNAL_BYTES = 10_000
const SPARE_BYTES = 1e9

const PARTS = {merge: measureMerge, 'one-way': measureOneWay, library: measureLibrary}

async function measure(root: string, options: Options): Promise<void> {
    const git = watchGitMemory(path.join(root, 'git-memory'))
    const report = createReport([PROGRAM_MEMORY, git])
    process.stdout.write(`\n${options.count} samples. Seed ${options.seed}. Node ${process.versions.node}, ${process.platform}. `
        + `Load average at the start: ${os.loadavg().map(load => load.toFixed(2)).join(', ')}.\n\n`)
    report.begin()
    try {
        for (const [name, part] of Object.entries(PARTS)) {
            if (options.part === undefined || options.part === name) {
                await part(root, options, createCommandRunner(), report)
            }
        }
    } finally {
        git.stop()
    }
    report.finish()
}

void runScript({
    script: __filename, args: process.argv.slice(2), parts: Object.keys(PARTS), measure,
    neededBytes: count => count * (4 * FILE_SIZE + 6 * JOURNAL_BYTES) + SPARE_BYTES,
})
