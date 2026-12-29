/** How much memory other processes than this one take in a measurement, which node tells nothing of. */
import {spawn} from "node:child_process"
import {readFileSync, writeFileSync} from "node:fs"
import {Gauge} from "./report"

/** Adds up, five times a second, what those processes have that the condition is about, for as long as the leader of the group runs. */
const samplerFor = (condition: string): string => `while kill -0 "$1" 2>/dev/null; do
    ps -A -ww -o pgid=,rss=,args= | awk -v group="$1" -v folder="$3" '${condition} {sum += $2} END {print sum + 0}' >> "$2"
    sleep 0.2
done`

export interface WatchedMemory extends Gauge {
    stop(): void
}

/**
 * Starts watching, and notes what it sees in a file. This must be the leader of its process group, as the run of a
 * script is. A peak between two looks is missed, so what this gives is the least that those processes had.
 */
function watch(title: string, file: string, condition: string, folder = ''): WatchedMemory {
    writeFileSync(file, '')
    const sampler = spawn('sh', ['-c', samplerFor(condition), 'sh', String(process.pid), file, folder], {stdio: ['ignore', 'ignore', 'inherit']})
    return {
        title,
        read(): string {
            const seen = readFileSync(file, 'utf8').split('\n').filter(line => line !== '').map(Number)
            writeFileSync(file, '')
            return seen.length === 0 ? '-' : (seen.reduce((most, now) => Math.max(most, now), 0) / 1024).toFixed(0)
        },
        stop: () => void sampler.kill(),
    }
}

/** The git processes that this one started. */
export const watchGitMemory = (file: string): WatchedMemory =>
    watch('git: highest seen in this step (MiB)', file, '$1 == group && $3 ~ /(^|\\/)git[^\\/]*$/')

/**
 * All that works for the other machines, whose programs and libraries are in this folder: they are started by sshd, in process
 * groups of their own. Their rsync is not seen, as nothing in its words tells whose it is.
 */
export const watchOtherMachines = (file: string, folder: string): WatchedMemory =>
    watch('other machine: highest seen in this step (MiB)', file, '$1 != group && index($0, folder "/")', folder)
