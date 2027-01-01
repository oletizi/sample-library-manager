/** The commands that are about other machines. */
import {hostname} from "node:os"
import path from "node:path"
import {UsageError} from "@/cli/args"
import {Context, done, Outcome} from "@/cli/context"
import {plain} from "@/cli/plain"
import {askingForSpace, configPath, dropJoinNote, isSameFolder, joinNote, setUp, setUpMeanwhile} from "@/cli/setup"
import {connectedLines, heldAsBegunLine, joinedLines, progressLine, readingLine, syncLines} from "@/cli/sync-lines"
import {ManagerError} from "@/manager/errors"
import {joinLibrary, joinTarget} from "@/manager/join"
import {aboutUnfinished, unfinishedJoin} from "@/manager/joining-file"
import {Layout, layoutFor, LibraryConfig, loadConfig, saveConfig} from "@/manager/layout"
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
function isDone({machines, missing, missingOldVersions, kept, notRemoved}: SyncReport): boolean {
    // With no machine connected nothing is sent, and what others have of this one's audio cannot be known here.
    return machines.length > 0 && machines.every(({problem}) => problem === null)
        && missing.length + missingOldVersions.length + kept.length + notRemoved.length === 0
}

export async function syncMachines({args: {positionals, allVersions}, io, json}: Context, library: SampleLibrary): Promise<Outcome> {
    requireWords(positionals)
    const report = await library.sync({machines: positionals, allVersions, onProgress: showProgress({io, json})})
    return done(report, syncLines(report), isDone(report) ? 0 : 4)
}

export async function connectMachine({args: {positionals: [address], program = PROGRAM}}: Context, library: SampleLibrary):
    Promise<Outcome> {
    const connected = await library.connect({address, program})
    return done(connected, connectedLines(connected))
}

export async function disconnectMachine({args: {positionals}}: Context, library: SampleLibrary): Promise<Outcome> {
    requireWords(positionals)
    const [name] = positionals
    await library.disconnect(name)
    return done({disconnected: name}, [`${name} is no longer known here. What came from it stays in the library.`])
}

/** Refuses if this machine works with another library. Gives the config. */
async function requireFree(file: string, {folder}: Layout): Promise<LibraryConfig | null> {
    const current = await loadConfig(file)
    if (current && !await isSameFolder(current.folder, folder)) {
        throw new ManagerError('ALREADY_EXISTS', `This machine works with the library ${current.folder}, as ${file} says. To work with the `
            + 'one that you join in its place, first give that file another name; the library itself stays as it is. To have both, set '
            + 'SAMPLE_LIBRARY_CONFIG to a different config file', [current.folder])
    }
    return current
}

/** The folder of a join that has begun, as its note says. */
async function loadJoinNote(file: string): Promise<LibraryConfig | null> {
    const note = joinNote(file)
    try {
        return await loadConfig(note)
    } catch (e) {
        throw e instanceof ManagerError && e.code === 'BAD_RECORD'
            ? new ManagerError(e.code, `The note of a join that was begun is damaged: ${note}. It only tells which folder that was for. Remove `
                + 'that file, and then join again', [note]) : e
    }
}

/** Refuses if this machine has begun to join a library into another folder. */
async function requireNoOtherJoin(file: string, {folder}: Layout): Promise<void> {
    const begun = await loadJoinNote(file)
    if (begun && !await isSameFolder(begun.folder, folder)) {
        const layout = layoutFor(begun.folder)
        const left = await unfinishedJoin(layout)
        if (left) {
            throw new ManagerError('ALREADY_EXISTS', aboutUnfinished(layout, left, `Now another folder was given: ${folder}`), [left.dir])
        }
    }
}

export async function joinMachine({args, io, deps, json}: Context): Promise<Outcome> {
    const {positionals: [address], program = PROGRAM, to, audioFrom, name, acceptDoubleSpace, hold} = args
    if (!to) {
        throw new UsageError('join needs --to <folder>, a new or empty folder for the samples')
    }
    if (audioFrom === '') {
        throw new UsageError('--audio-from needs the name of a folder')
    }
    if (hold.includes('')) {
        throw new UsageError('--hold needs the name of a folder of the library')
    }
    requireWords([address])
    const layout = await joinTarget(path.resolve(io.cwd, to))
    const {folder} = layout
    const file = configPath(io)
    const current = await requireFree(file, layout)
    await requireNoOtherJoin(file, layout)
    let other: string | null = null
    try {
        const {report, taken, samples, notHeld, holding, machine} = await askingForSpace(folder, () => joinLibrary({address, program}, folder, {
            machineName: name ?? hostname(), keepsName: name === undefined, isSetUp: current !== null, acceptDoubleSpace, hold,
            audioFrom: audioFrom === undefined ? undefined : path.resolve(io.cwd, audioFrom),
            onProgress: showProgress({io, json}),
            onReading: files => json ? undefined : io.err(readingLine(files)),
            onHeldAsBegun: folders => json ? undefined : io.err(plain(heldAsBegunLine(folders))),
            onWithdrawn: () => dropJoinNote(file, folder),
            onBegin: async () => {
                // Another one can have begun since this one looked.
                await requireNoOtherJoin(file, layout)
                await saveConfig(joinNote(file), {version: 1, folder})
            },
            remember: async () => {
                // First, so that a library that the config names is never told of as an unfinished join.
                await dropJoinNote(file, folder)
                other = await setUp(file, folder, current)
            },
        }, deps))
        if (other !== null) {
            throw setUpMeanwhile(file, folder, other)
        }
        return done({folder, config: file, samples, notHeld, holding, machine, taken, report},
            joinedLines({folder, samples, notHeld, report, taken}, isDone(report)), isDone(report) ? 0 : 4)
    } catch (e) {
        if (!json && !(e instanceof ManagerError && e.code === 'ALREADY_EXISTS') && await unfinishedJoin(layout)) {
            io.err('The join did not come to its end, for the reason below. What is done stays: run the same command again to go on.')
        }
        throw e
    }
}
