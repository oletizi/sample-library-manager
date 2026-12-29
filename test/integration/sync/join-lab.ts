/** Machines that join a library, and what is to be true of them and of the others. */
import fs from "node:fs"
import path from "node:path"
import {FreeBytes} from "@/manager/file-cloner"
import {Joined, joinLibrary, JoinOptions} from "@/manager/join"
import {CommandRunner} from "@/manager/process"
import {LibraryDeps} from "@/manager/sample-library"
import {Ran, run} from "../cli/cli-lab"
import {depsWith, runner, stoppingAt} from "../manager/library-lab"
import {LabMachine, MachineLab} from "./machine-lab"
import {refsOf, SyncLab} from "./sync-lab"

/** Copies in full, also where the disk could share. */
export const noSharing: CommandRunner = {
    run: async (command, args, options) => args.includes('--reflink=always')
        ? runner.run('/bin/sh', ['-c', 'echo "cp: failed to clone" >&2; exit 1'])
        : runner.run(command, args.filter(arg => arg !== '-c' || path.basename(command) !== 'cp'), options),
}

/** Everything in a folder, with what `ls -l` would show, and the contents. */
export function pictureOf(dir: string): readonly object[] {
    return ['', ...fs.readdirSync(dir, {recursive: true, encoding: 'utf8'}).sort()].map(name => {
        const file = path.join(dir, name)
        const stats = fs.lstatSync(file)
        const {mtimeMs, mode, ino, size} = stats
        return {
            name, mtimeMs, mode, ino,
            ...stats.isFile() ? {size, content: fs.readFileSync(file, 'hex')} : stats.isSymbolicLink() ? {to: fs.readlinkSync(file)} : {},
        }
    })
}

/** All that a machine has but what it knows of others: its folder, store, records, own history and config. */
export function ownOf(machine: LabMachine): object {
    const data = fs.readdirSync(machine.data).filter(name => name !== 'journal' && fs.statSync(path.join(machine.data, name)).size > 0)
    return {
        folder: pictureOf(machine.folder), config: fs.readFileSync(machine.config, 'utf8'),
        data: data.map(name => [name, fs.statSync(path.join(machine.data, name)).isDirectory()
            ? pictureOf(path.join(machine.data, name)) : fs.readFileSync(path.join(machine.data, name), 'hex')]),
        refs: refsOf(machine).split('\n').filter(line => !line.startsWith('refs/machines/')),
        settings: fs.readFileSync(path.join(machine.data, 'journal', 'config'), 'utf8'),
    }
}

/** The words to join a library through a machine that has it. */
export const joinWords = (to: Pick<LabMachine, 'folder'>, {peer: {address, program}}: Pick<LabMachine, 'peer'>, ...more: readonly string[]): readonly string[] =>
    ['join', address, '--program', program, '--to', to.folder, '--name', 'laptop', '--accept-double-space', ...more]

/** Joins on the command line. */
export const joinCli = (lab: SyncLab, to: LabMachine, through: Pick<LabMachine, 'peer'>, ...more: readonly string[]): Promise<Ran> =>
    lab.cli(to, ...joinWords(to, through, ...more))

/** Runs any command on a machine that has these dependencies. */
export const cliWith = ({ssh}: MachineLab, machine: LabMachine, deps: Partial<LibraryDeps>, ...argv: readonly string[]): Promise<Ran> =>
    run(argv, {SAMPLE_LIBRARY_CONFIG: machine.config, HOME: machine.root}, {deps: depsWith({ssh, ...deps})})

/** The same through the API, which writes no config. */
export const join = ({ssh}: MachineLab, to: LabMachine, {peer}: Pick<LabMachine, 'peer'>, options: Partial<JoinOptions> = {},
                     deps: Partial<LibraryDeps> = {}): Promise<Joined> =>
    joinLibrary(peer, to.folder, {machineName: 'laptop', acceptDoubleSpace: true, ...options}, depsWith({ssh, ...deps}))

/** What is beside the sample folder, and beside the config file: nothing of a join may stay there. */
export const leftBeside = (machine: LabMachine): readonly string[] => fs.readdirSync(machine.root).filter(name => name !== 'outside').sort()

/** The names of all that a machine has once it is a member, and nothing more. */
export const memberNames = (machine: LabMachine): readonly string[] =>
    [machine.folder, machine.data, machine.config].map(name => path.basename(name)).sort()

/** The ID that an unfinished join has given to the machine; null if there is none. */
export function idOfUnfinished({data}: LabMachine): string | null {
    const file = [data, `${data}.partial`].map(dir => path.join(dir, 'joining.json')).find(fs.existsSync)
    if (file === undefined) {
        return null
    }
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'string') {
        throw new Error(`There is no ID in ${file}`)
    }
    return value.id
}

/** Writes an older copy of samples outside the library, and gives its folder. */
export function oldCopy(machine: LabMachine, files: Readonly<Record<string, string>>): string {
    for (const [name, content] of Object.entries(files)) {
        machine.writeOutside(path.join('old', name), content)
    }
    return path.join(machine.root, 'outside', 'old')
}

/** Stops before the history comes, when the library has not got its name yet. */
export const noFetch: CommandRunner = {
    run: async (command, args, options) => {
        if (command === 'git' && args.includes('fetch')) {
            throw new Error('stop')
        }
        return runner.run(command, args, options)
    },
}

/** The two places in which a join can stop: before the library is there, and after. */
export const HALFWAY = [
    ['before the library is there', {runner: noFetch}, '.partial'], ['while the folder is filled', stoppingAt('projected'), ''],
] as const

/** Where every copy takes its own space, as `noSharing` has it, with so much left for the library. */
export function leaving(free: number): FreeBytes {
    let probed = 2 ** 40
    return async dir => dir.endsWith('.partial') ? probed -= 64 * 1024 * 1024 : free
}
