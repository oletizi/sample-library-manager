/**
 * `peer`, which another machine runs over SSH to ask this one something. It is not for owners, so it is not in the help.
 * Whoever may log in can run it with any words and any input, so all of them are checked before they are used.
 */
import {UsageError} from "@/cli/args"
import {errorParts} from "@/cli/error-report"
import {toJson} from "@/cli/output"
import {plain} from "@/cli/plain"
import {configPath, defaultDeps} from "@/cli/setup"
import {ManagerError} from "@/manager/errors"
import {loadConfig} from "@/manager/layout"
import type {LibraryDeps} from "@/manager/sample-library"
import {runInPlace} from "@/manager/process"
import {openPeerService, PeerService} from "@/manager/sync/peer-service"
import {RsyncVerb} from "@/manager/sync/rsync"
import {
    AcceptAnswer, AdoptAnswer, ConfirmAnswer, contentLine, ErrorAnswer, LackingAnswer, readContents, requireMachineId,
} from "@/manager/sync/wire"

export interface PeerIo {
    /** Read only by the verbs that take a list. */
    readonly input: AsyncIterable<unknown>
    /** For the answer, and for nothing else. */
    readonly out: (line: string) => void
    readonly err: (line: string) => void
    readonly env: NodeJS.ProcessEnv
    readonly cwd: string
}

interface Call {
    /** What follows the verb. */
    readonly words: readonly string[]
    readonly io: PeerIo
    readonly deps: LibraryDeps
}

/** Does all that a verb is for, and gives the exit code. One that passes its input and output through prints no answer. */
type Verb = (call: Call) => Promise<number>

async function openService({io, deps}: Call): Promise<PeerService> {
    const file = configPath(io)
    const config = await loadConfig(file)
    if (!config) {
        throw new ManagerError('NO_LIBRARY', `This machine is not set up for a library: there is no ${file}. It has to join one first or, if `
            + 'its library data was restored, be set up for that: sample-library init <the restored sample folder>', [file])
    }
    return openPeerService(config.folder, deps)
}

/** Prints an error in the place of an answer, and returns the exit code that it stands for. */
function told(error: unknown, print: (line: string) => void, {env, err}: PeerIo): number {
    const {code, message, details} = errorParts(error)
    const answer: ErrorAnswer = {error: {code, message, details}}
    print(toJson(answer))
    if (code === 'UNEXPECTED' && env.DEBUG && error instanceof Error) {
        (error.stack ?? '').split('\n').forEach(line => err(plain(line)))
    }
    return code === 'BAD_USAGE' ? 2 : 1
}

/** A verb that answers with one JSON value, or with the error in its place. `takes` names the words after the asker's ID. */
function answering(takes: readonly string[],
                   work: (call: Call, asker: string, words: readonly string[]) => Promise<unknown>): Verb {
    return async call => {
        const {io} = call
        try {
            const [asker, ...words] = call.words
            if (asker === undefined || words.length !== takes.length) {
                throw new UsageError(`This takes: ${['<ID of the machine that asks>', ...takes].join(' ')}`)
            }
            requireMachineId(asker)
            io.out(toJson(await work(call, asker, words)))
            return 0
        } catch (e) {
            return told(e, io.out, io)
        }
    }
}

/** Runs the system's rsync with the input and outputs of this process. An error goes where rsync prints its own. */
function moving(verb: RsyncVerb): Verb {
    return async call => {
        try {
            const [asker = '', ...words] = call.words
            requireMachineId(asker)
            const {folder, args} = await (await openService(call)).rsync(asker, verb, words)
            return await runInPlace('rsync', args, folder) ?? 1
        } catch (e) {
            return told(e, call.io.err, call.io)
        }
    }
}

const VERBS: ReadonlyMap<string, Verb> = new Map([
    ['hello', answering([], async (call, asker) => (await openService(call)).hello(asker))],
    ['lacking', answering([], async (call): Promise<LackingAnswer> => {
        const service = await openService(call)
        const contents = await readContents(call.io.input)
        return {asked: contents.length, lacking: (await service.lacking(contents)).map(contentLine)}
    })],
    ['accept', answering(['<ref>'], async (call, asker, [ref]): Promise<AcceptAnswer> => {
        await (await openService(call)).accept(asker, ref)
        return {accepted: ref}
    })],
    ['adopt', answering([], async (call, asker): Promise<AdoptAnswer> => {
        const service = await openService(call)
        const expected = await readContents(call.io.input)
        return {asked: expected.length, ...await service.adopt(asker, expected)}
    })],
    ['confirm', answering(['<mark>'], async (call, asker, [mark]): Promise<ConfirmAnswer> => {
        const service = await openService(call)
        const contents = await readContents(call.io.input)
        return {asked: contents.length, ...await service.confirm(asker, mark, contents)}
    })],
    ['rsync-out', moving('rsync-out')],
    ['rsync-in', moving('rsync-in')],
])

/** Answers what the words after `peer` ask, and returns the exit code. */
export async function runPeer(words: readonly string[], io: PeerIo, deps: LibraryDeps = defaultDeps()): Promise<number> {
    const [name = '', ...others] = words
    const verb = VERBS.get(name) ?? answering([], async () => {
        throw new UsageError(`sample-library on this machine cannot be asked for ${JSON.stringify(name)}`)
    })
    return verb({words: others, io, deps})
}
