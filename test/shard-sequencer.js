/**
 * Divides the tests among the parallel jobs of a GitHub run (`jest --shard`) so that these take about the same time. Jest's own
 * division goes by a hash of the names, which gave one job far more of the slow files than another. Every test is in
 * exactly one part. Without `--shard` this does what jest does.
 */
const fs = require('node:fs')
const path = require('node:path')
const {default: Sequencer} = require('@jest/test-sequencer')

/** Seconds that the slow files take on GitHub's macOS. They only spread the work: a wrong number makes a job longer, no more. */
const SLOW = new Map([
    ['test/integration/sync/join-part-killed-1.test.ts', 260],
    ['test/integration/sync/join-part-killed-2.test.ts', 260],
    ['test/integration/sync/join-part-killed-3.test.ts', 260],
    ['test/integration/manager/not-held-changes.test.ts', 300],
    ['test/integration/sync/sync-part.test.ts', 220],
    ['test/integration/sync/join-part.test.ts', 120],
    ['test/integration/sync/join-killed-2.test.ts', 270],
    ['test/integration/sync/join-killed-1.test.ts', 260],
    ['test/integration/sync/join-killed-3.test.ts', 260],
    ['test/integration/sync/space.test.ts', 210],
    ['test/integration/sync/sync-killed-1.test.ts', 200],
    ['test/integration/sync/sync-faults.test.ts', 180],
    ['test/integration/sync/sync-killed-4.test.ts', 170],
    ['test/integration/sync/sync-killed-2.test.ts', 170],
    ['test/integration/sync/sync-killed-3.test.ts', 170],
    ['test/integration/sync/sync-cut-before.test.ts', 160],
    ['test/integration/sync/sync-cut-after.test.ts', 160],
    ['test/integration/manager/library-merge.test.ts', 160],
    ['test/integration/manager/interruption.test.ts', 140],
    ['test/integration/sync/session-sync-random.test.ts', 100],
    ['test/integration/sync/session-holding-random.test.ts', 110],
    ['test/integration/sync/sync-account.test.ts', 130],
    ['test/integration/sync/sync-damaged-killed.test.ts', 100],
    ['test/integration/sync/sync-damaged.test.ts', 150],
    ['test/scale/scale.test.ts', 150],
    ['test/integration/sync/leaving.test.ts', 130],
    ['test/integration/sync/rules-apart.test.ts', 130],
    ['test/integration/sync/leaving-care.test.ts', 150],
    ['test/integration/sync/leaving-killed.test.ts', 170],
    ['test/integration/sync/shared-store.test.ts', 80],
    ['test/integration/sync/check-leaving.test.ts', 40],
    ['test/integration/sync/damaged-list.test.ts', 120],
    ['test/integration/manager/library-resolve.test.ts', 120],
    ['test/integration/manager/library-settling.test.ts', 120],
    ['test/integration/sync/sync.test.ts', 110],
    ['test/integration/cli/cli-sync.test.ts', 110],
    ['test/integration/manager/library-merge-audio.test.ts', 100],
    ['test/integration/manager/session-merge-random-2.test.ts', 100],
    ['test/integration/manager/session-merge-random-3.test.ts', 100],
    ['test/integration/manager/unreadable.test.ts', 100],
    ['test/integration/sync/join.test.ts', 90],
    ['test/integration/cli/cli-holding.test.ts', 70],
    ['test/integration/manager/long-paths.test.ts', 80],
    ['test/integration/cli/cli-conflict-commands.test.ts', 80],
    ['test/integration/sync/sync-archive.test.ts', 80],
    ['test/integration/manager/uncertain-edits.test.ts', 80],
    ['test/integration/sync/join-end.test.ts', 80],
    ['test/integration/manager/import-killed-1.test.ts', 70],
    ['test/integration/manager/import-killed-2.test.ts', 70],
    ['test/integration/sync/join-trouble.test.ts', 70],
    ['test/integration/sync/audio-transfer.test.ts', 70],
    ['test/integration/sync/archived-list.test.ts', 60],
    ['test/integration/cli/cli-conflicts.test.ts', 60],
    ['test/integration/manager/state-rebuild.test.ts', 60],
    ['test/integration/sync/sharing.test.ts', 60],
    ['test/integration/manager/history-merger-random.test.ts', 50],
    ['test/integration/manager/status-pending.test.ts', 50],
    ['test/integration/manager/session-merge-random-1.test.ts', 50],
    ['test/integration/manager/sample-library.test.ts', 50],
    ['test/integration/manager/journal-receive-merges.test.ts', 40],
    ['test/integration/sync/join-audio.test.ts', 40],
    ['test/integration/sync/confirming.test.ts', 40],
    ['test/integration/manager/skipped-files.test.ts', 40],
    ['test/integration/manager/library-import.test.ts', 40],
    ['test/integration/cli/cli-uncertain.test.ts', 40],
    ['test/integration/manager/journal-receive.test.ts', 40],
    ['test/integration/sync/skipped-sync.test.ts', 30],
    ['test/integration/manager/other-disk.test.ts', 30],
    ['test/integration/cli/cli-import-standing.test.ts', 30],
    ['test/integration/manager/restore-check.test.ts', 30],
    ['test/integration/cli/cli-review.test.ts', 30],
])
/** For all others, and for files that are new. */
const USUAL = 8

const secondsOf = file => SLOW.get(file) ?? USUAL

/** Gives the files, by their path in the project, of each of `count` parts. */
function divide(files, count) {
    const parts = Array.from({length: count}, () => ({seconds: 0, files: []}))
    for (const file of slowestFirst(files)) {
        const least = parts.reduce((one, other) => other.seconds < one.seconds ? other : one)
        least.files.push(file)
        least.seconds += secondsOf(file)
    }
    return parts.map(part => part.files)
}

/** The same order on every machine, whatever order the disk lists the files in. */
const slowestFirst = files => [...files].sort((a, b) => secondsOf(b) - secondsOf(a) || (a < b ? -1 : 1))

module.exports = class ShardSequencer {
    constructor(options) {
        this.usual = new Sequencer(options)
        this.isPart = false
    }

    shard(tests, {shardIndex, shardCount}) {
        if (tests.length === 0) {
            return []
        }
        const byFile = new Map(tests.map(test =>
            [path.relative(test.context.config.rootDir, test.path).split(path.sep).join('/'), test]))
        const {rootDir} = tests[0].context.config
        const gone = [...SLOW.keys()].filter(file => !fs.existsSync(path.join(rootDir, file)))
        if (gone.length > 0) {
            throw new Error(`test/shard-sequencer.js names files that are not there: ${gone.join(', ')}`)
        }
        this.isPart = true
        return divide([...byFile.keys()], shardCount)[shardIndex - 1].map(file => byFile.get(file))
    }

    /** The parts are in order already, slowest first, so that none is begun when the others are done. */
    sort(tests) {
        return this.isPart ? tests : this.usual.sort(tests)
    }

    allFailedTests(tests) {
        return this.usual.allFailedTests(tests)
    }

    cacheResults(tests, results) {
        return this.usual.cacheResults(tests, results)
    }
}
