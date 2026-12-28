/** Audio in the stores of the machines of a lab, and what happens to it on the way. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {freeBytesOf} from "@/manager/file-cloner"
import {openParts} from "@/manager/library-parts"
import {CommandRunner} from "@/manager/process"
import {TransferDeps} from "@/manager/sync/audio-transfer"
import {Content} from "@/manager/types"
import {LibraryLab, runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {LabMachine, MachineLab} from "./machine-lab"

export const contentOf = (text: string): Content => ({hash: hashOf(text), size: Buffer.byteLength(text)})

export const storedAt = (lab: LibraryLab, text: string): string =>
    path.join(lab.data, 'store', hashOf(text).slice(0, 2), hashOf(text))

/** Puts audio into a store, as if it had always been there, and gives its contents. */
export function put(lab: LibraryLab, texts: readonly string[]): readonly Content[] {
    for (const text of texts) {
        fs.mkdirSync(path.dirname(storedAt(lab, text)), {recursive: true})
        fs.writeFileSync(storedAt(lab, text), text, {mode: 0o444})
    }
    return texts.map(contentOf)
}

/** Replaces a stored file, or anything else that has its name. */
export function overwrite(file: string, content: string): void {
    fs.rmSync(file, {force: true})
    fs.writeFileSync(file, content)
}

/** Texts that nobody else has, of this many bytes each. */
export const texts = (name: string, count: number, size = 0): string[] =>
    Array.from({length: count}, (_, index) => `${name} ${index} `.padEnd(size, `${index}`))

export async function depsOf(lab: LibraryLab, changed: Partial<TransferDeps> = {}): Promise<TransferDeps> {
    const {layout, machine: {sharesBlocks}, store} = await openParts(lab.folder, runner, () => new Date())
    return {runner, layout, store, sharesBlocks, freeBytes: freeBytesOf, stillToPlace: async () => [], ...changed}
}

/** Everything below a folder, by its path in it; none if the folder is not there. */
export function below(folder: string): string[] {
    return fs.existsSync(folder) ? fs.readdirSync(folder, {recursive: true, encoding: 'utf8'}).sort() : []
}

/** What lies in the places where audio arrives. */
export const incomingOf = (lab: LibraryLab): string[] => below(path.join(lab.data, 'incoming')).filter(name => name.includes(path.sep))

/**
 * The machine with a program in front of its own. In that, "$2" is the verb, `$real "$@"` does what was asked, `$n` tells
 * how many times this verb was asked for, and `cut` breaks the connection off.
 */
export function withProgram(lab: MachineLab, to: LabMachine, name: string, ...lines: readonly string[]): Pick<LabMachine, 'peer'> {
    const counts = path.join(lab.sshLab.home, `${name}-count`)
    return {peer: {address: to.name, program: lab.script(name,
        `real='${to.peer.program}'; echo >> "${counts}-$2"; n=$(($(wc -l < "${counts}-$2")))`,
        'cut() { kill -9 $PPID; exit 1; }', ...lines)}}
}

/** How often a program of `withProgram` was asked for a verb. */
export function timesAsked(lab: MachineLab, name: string, verb: string): number {
    const file = path.join(lab.sshLab.home, `${name}-count-${verb}`)
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0
}

export interface Rsyncs {
    readonly apple: string | null
    readonly three: string | null
}

/** The rsyncs on this computer, of the two kinds that there are. */
export function findRsyncs(): Rsyncs {
    const files = [...(process.env.PATH ?? '').split(path.delimiter), '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']
        .map(dir => path.join(dir, 'rsync')).filter(file => path.isAbsolute(file) && fs.existsSync(file))
    const versions = files.map(file => ({file, version: execFileSync(file, ['--version'], {encoding: 'utf8'})}))
    return {
        apple: versions.find(({version}) => version.startsWith('openrsync'))?.file ?? null,
        three: versions.find(({version}) => /^rsync\s+version v?3\./.test(version))?.file ?? null,
    }
}

/** Runs this rsync wherever `rsync` is asked for. */
export const runningRsync = (file: string): CommandRunner =>
    ({run: (command, args, options) => runner.run(command === 'rsync' ? file : command, args, options)})
