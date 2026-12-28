/** The commands that are about other machines. */
import {UsageError} from "@/cli/args"
import {Context, done, Outcome} from "@/cli/context"
import {plain} from "@/cli/plain"
import {connectedLines, progressLine, syncLines} from "@/cli/sync-lines"
import {SampleLibrary} from "@/manager/sample-library"
import {SyncReport} from "@/manager/sync/types"

/** What starts the program on another machine unless the owner says otherwise. */
const PROGRAM = 'sample-library'

function requireWords(words: readonly string[]): void {
    if (words.includes('')) {
        throw new UsageError('The name of a machine cannot be empty')
    }
}

/** Whether everything that was asked for was done. */
function isDone({machines, missing, missingOldVersions, kept}: SyncReport): boolean {
    return machines.every(({problem}) => problem === null) && missing.length + missingOldVersions.length + kept.length === 0
}

export async function syncMachines({args: {positionals, allVersions}, io, json}: Context, library: SampleLibrary): Promise<Outcome> {
    requireWords(positionals)
    const report = await library.sync({
        machines: positionals, allVersions,
        // Not part of the result, and a long sync should not look as if it hung.
        onProgress: step => json ? undefined : io.err(plain(progressLine(step))),
    })
    return done(report, syncLines(report), isDone(report) ? 0 : 4)
}

export async function connectMachine({args: {positionals: [address], program = PROGRAM}}: Context, library: SampleLibrary):
    Promise<Outcome> {
    const peer = await library.connect({address, program})
    return done(peer, connectedLines(peer))
}

export async function disconnectMachine({args: {positionals}}: Context, library: SampleLibrary): Promise<Outcome> {
    requireWords(positionals)
    const [name] = positionals
    await library.disconnect(name)
    return done({disconnected: name}, [`${name} is no longer known here. What came from it stays in the library.`])
}
