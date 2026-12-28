/** The commands that are about other machines. */
import {rm} from "node:fs/promises"
import {hostname} from "node:os"
import path from "node:path"
import {UsageError} from "@/cli/args"
import {Context, done, Outcome} from "@/cli/context"
import {plain} from "@/cli/plain"
import {askingForSpace, configPath, isSameFolder} from "@/cli/setup"
import {connectedLines, joinedLines, progressLine, syncLines} from "@/cli/sync-lines"
import {ManagerError} from "@/manager/errors"
import {aboutUnfinished, joinLibrary, joinTarget} from "@/manager/join"
import {unfinishedJoin} from "@/manager/joining-file"
import {Layout, layoutFor, loadConfig, saveConfig} from "@/manager/layout"
import {SampleLibrary} from "@/manager/sample-library"
import {SyncProgress, SyncReport} from "@/manager/sync/types"

/** What starts the program on another machine unless the owner says otherwise. */
const PROGRAM = 'sample-library'

function requireWords(words: readonly string[]): void {
    if (words.includes('')) {
        throw new UsageError('The name of a machine cannot be empty')
    }
}

/** Not part of the result, and a long sync should not look as if it hung. */
const showProgress = ({io, json}: Pick<Context, 'io' | 'json'>) => (step: SyncProgress): void =>
    json ? undefined : io.err(plain(progressLine(step)))

/** Whether everything that was asked for was done. */
function isDone({machines, missing, missingOldVersions, kept}: SyncReport): boolean {
    return machines.every(({problem}) => problem === null) && missing.length + missingOldVersions.length + kept.length === 0
}

export async function syncMachines({args: {positionals, allVersions}, io, json}: Context, library: SampleLibrary): Promise<Outcome> {
    requireWords(positionals)
    const report = await library.sync({machines: positionals, allVersions, onProgress: showProgress({io, json})})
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

/** Beside the config file, which is written last: the folder of a join that has begun, so that another one can tell of it. */
const joinNote = (config: string): string => `${config}.joining`

/** Refuses if this machine works with another library, or has begun to join one into another folder. */
async function requireFree(file: string, {folder}: Layout): Promise<void> {
    const current = await loadConfig(file)
    if (current && !await isSameFolder(current.folder, folder)) {
        throw new ManagerError('ALREADY_EXISTS', `This machine works with the library ${current.folder}, as ${file} says. To work with the `
            + 'one that you join in its place, first give that file another name; the library itself stays as it is. To have both, set '
            + 'SAMPLE_LIBRARY_CONFIG to a different config file', [current.folder])
    }
    const begun = await loadConfig(joinNote(file))
    if (begun && !await isSameFolder(begun.folder, folder)) {
        const layout = layoutFor(begun.folder)
        const left = await unfinishedJoin(layout)
        if (left) {
            throw new ManagerError('ALREADY_EXISTS', `${aboutUnfinished(layout, left)}. Now another folder was given: ${folder}`, [left.dir])
        }
    }
}

export async function joinMachine({args, io, deps, json}: Context): Promise<Outcome> {
    const {positionals: [address], program = PROGRAM, to, audioFrom, name = hostname(), acceptDoubleSpace} = args
    if (!to) {
        throw new UsageError('join needs --to <folder>, a new or empty folder for the samples')
    }
    if (audioFrom === '') {
        throw new UsageError('--audio-from needs the name of a folder')
    }
    requireWords([address])
    const layout = await joinTarget(path.resolve(io.cwd, to))
    const {folder} = layout
    const file = configPath(io)
    const note = joinNote(file)
    await requireFree(file, layout)
    await saveConfig(note, {version: 1, folder})
    try {
        const {library, report, taken} = await askingForSpace(folder, () => joinLibrary({address, program}, folder, {
            machineName: name, acceptDoubleSpace, audioFrom: audioFrom === undefined ? undefined : path.resolve(io.cwd, audioFrom),
            onProgress: showProgress({io, json}),
            remember: async () => {
                await saveConfig(file, {version: 1, folder})
                await rm(note, {force: true})
            },
        }, deps))
        const {samples} = await library.status()
        return done({folder, config: file, samples, machine: await library.machine(), taken, report},
            joinedLines({folder, samples, report, taken}, isDone(report)), isDone(report) ? 0 : 4)
    } catch (e) {
        if (!await unfinishedJoin(layout)) {
            // Nothing was begun that has to be told of. The first error is the one to report.
            await rm(note, {force: true}).catch(() => undefined)
        } else if (!json && !(e instanceof ManagerError && ['ALREADY_EXISTS', 'LOCKED'].includes(e.code))) {
            io.err('The join did not come to its end, for the reason below. What is done stays: run the same command again to go on.')
        }
        throw e
    }
}
