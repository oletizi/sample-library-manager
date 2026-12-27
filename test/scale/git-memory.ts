/** How much memory the git processes of a measurement take, which node tells nothing of. */
import {spawn} from "node:child_process"
import {readFileSync, writeFileSync} from "node:fs"
import {Gauge} from "./report"

/** Adds up, five times a second, what the git processes of one process group have, for as long as its leader runs. */
const SAMPLER = `while kill -0 "$1" 2>/dev/null; do
    ps -A -o pgid=,rss=,comm= | awk -v group="$1" '$1 == group && $3 ~ /(^|\\/)git[^\\/]*$/ {sum += $2} END {print sum + 0}' >> "$2"
    sleep 0.2
done`

export interface GitMemory extends Gauge {
    stop(): void
}

/**
 * Starts watching, and notes what it sees in a file. This must be the leader of its process group, as the run of a
 * script is. A peak between two looks is missed, so what this gives is the least that git had.
 */
export function watchGitMemory(file: string): GitMemory {
    writeFileSync(file, '')
    const sampler = spawn('sh', ['-c', SAMPLER, 'sh', String(process.pid), file], {stdio: ['ignore', 'ignore', 'inherit']})
    return {
        title: 'git: highest seen in this step (MiB)',
        read(): string {
            const seen = readFileSync(file, 'utf8').split('\n').filter(line => line !== '').map(Number)
            writeFileSync(file, '')
            return seen.length === 0 ? '-' : (seen.reduce((most, now) => Math.max(most, now), 0) / 1024).toFixed(0)
        },
        stop: () => void sampler.kill(),
    }
}
