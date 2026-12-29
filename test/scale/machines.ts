/** Several machines on this computer for a measurement. They reach each other over real SSH, but only on loopback. */
import {mkdir, writeFile} from "node:fs/promises"
import {randomUUID} from "node:crypto"
import path from "node:path"
import {CommandRunner, DEFAULT_SETTLE_MS, LibraryDeps, openLibrary, PeerAddress, RunOptions, SampleLibrary} from "@/main"
import {layoutFor, saveConfig} from "@/manager/layout"
import {loadMachine, saveMachine} from "@/manager/machine-file"
import {compileCli} from "../integration/sync/compiled-cli"
import {createSshLab} from "../integration/sync/ssh-lab"
import {say} from "./report"

/** A command that takes less is not worth a line in the progress. */
const TOLD_SECONDS = 0.5

export interface Machine {
    readonly name: string
    readonly folder: string
    /** How the others reach it. */
    readonly peer: PeerAddress
    open(): Promise<SampleLibrary>
}

export interface Machines {
    readonly deps: LibraryDeps
    /** A machine whose sample folder is, or will be, in a folder with its name. */
    machine(name: string): Promise<Machine>
    /** Gives a machine a copy of the folder and data of another one, and an ID of its own. The copies share their blocks if they can. */
    copy(from: Machine, to: Machine): Promise<void>
    stop(): Promise<void>
}

/** What a command is called in the progress: the program, and what it was asked for. */
function nameOf(command: string, args: readonly string[]): string {
    const verb = args.map(word => / '?peer'? '?([a-z-]+)/.exec(word)?.[1]).find(found => found !== undefined)
        ?? args.find(word => !word.startsWith('-') && !word.includes('=')) ?? ''
    return `${path.basename(command)} ${path.basename(verb)}`
}

/** Tells on stderr how long each command took, so that one can see where the time of a step goes. */
function telling(runner: CommandRunner): CommandRunner {
    return {
        async run(command: string, args: readonly string[], options?: RunOptions): Promise<Buffer> {
            const from = process.hrtime.bigint()
            try {
                return await runner.run(command, args, options)
            } finally {
                const seconds = Number(process.hrtime.bigint() - from) / 1e9
                if (seconds >= TOLD_SECONDS) {
                    say(`  ${nameOf(command, args)}: ${seconds.toFixed(2)} s`)
                }
            }
        },
    }
}

export async function createMachines(root: string, runner: CommandRunner): Promise<Machines> {
    const programs = path.join(root, 'programs')
    await mkdir(programs)
    const main = await compileCli(programs)
    const lab = await createSshLab({parent: root})
    const deps: LibraryDeps = {
        runner: telling(runner), now: () => new Date(), settleMs: DEFAULT_SETTLE_MS, onStep: () => undefined, ssh: lab.ssh,
    }
    return {
        deps,
        async machine(name) {
            const home = path.join(root, name)
            const folder = path.join(home, 'Samples')
            const [config, program] = [path.join(home, 'config.json'), path.join(programs, name)]
            await mkdir(home)
            await saveConfig(config, {version: 1, folder})
            await writeFile(program, `#!/bin/sh\nSAMPLE_LIBRARY_CONFIG='${config}' exec '${process.execPath}' '${main}' "$@"\n`, {mode: 0o755})
            return {name, folder, peer: {address: name, program}, open: () => openLibrary(folder, deps)}
        },
        async copy(from, to) {
            const [source, target] = [layoutFor(from.folder), layoutFor(to.folder)]
            const how = process.platform === 'darwin' ? ['-cRp'] : ['-a', '--reflink=auto']
            await runner.run('cp', [...how, source.folder, target.folder])
            await runner.run('cp', [...how, source.data, target.data])
            await saveMachine(target.machine, {...await loadMachine(target.machine), id: randomUUID(), name: to.name})
        },
        stop: () => lab.stop(),
    }
}

/** The first change that two machines have otherwise, or null if both have the same history. */
export async function historyDifference(one: Machine, other: Machine): Promise<string | null> {
    const [a, b] = await Promise.all([one, other].map(async machine => (await (await machine.open()).log()).map(({id, kind}) => `${kind} ${id}`)))
    return a.join('\n') === b.join('\n') ? null : `${one.name} has ${a.join(', ')}, and ${other.name} has ${b.join(', ')}`
}
