/** Several machines on this computer, each with a library, a config file, and a program to ask it things with over SSH. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {GitJournal, openJournal} from "@/manager/journal/git-journal"
import {createPeerLink, PeerLink} from "@/manager/sync/peer-link"
import {PeerAddress} from "@/manager/sync/types"
import {Contents, createLibraryLab, LibraryLab, runner} from "../manager/library-lab"
import {createTwin, journalOf, machineOf} from "../manager/twin-lab"
import {compiledCli} from "./compiled-cli"
import {createSshLab, SshLab} from "./ssh-lab"

/** For beforeAll with a lab: the first one in a run compiles the command line. */
export const LAB_TIMEOUT = 180_000

/** Every character that a shell would do something with is likely to be in some folder of an owner. */
export const ODD_FOLDER = `Jo's "best" $HOME & \`co\``

export interface LabMachine extends LibraryLab {
    /** Any machine of the lab can be reached at its name. */
    readonly name: string
    readonly id: string
    /** For SAMPLE_LIBRARY_CONFIG. */
    readonly config: string
    /** `program` runs the compiled command line with the config file of this machine. */
    readonly peer: PeerAddress
    journal(): Promise<GitJournal>
}

export interface MachineLab {
    readonly sshLab: SshLab
    /** The command to give as `ssh` in the dependencies of a library. */
    readonly ssh: readonly string[]
    /** A machine with a new library. Its sample folder has an odd name unless another is given. */
    machine(name: string, files?: Contents, folder?: string): Promise<LabMachine>
    /** Another machine of the same library: it begins with a copy of the first one's folder and data, under an ID of its own. */
    twin(of: LabMachine, name: string): LabMachine
    /** A machine that has nothing yet: no library, no sample folder and no config file. Its ID is there once it has joined one. */
    newcomer(name: string, folder?: string): LabMachine
    /** What one machine asks the other with. */
    link(from: LabMachine, to: {readonly peer: PeerAddress}): PeerLink
    /** Writes a shell script and gives the path of it, to use as a `program`. */
    script(name: string, ...lines: readonly string[]): string
    /** To be called in afterAll, also after a failure. */
    cleanUp(): Promise<void>
}

export async function createMachineLab(): Promise<MachineLab> {
    const main = await compiledCli()
    const sshLab = await createSshLab()
    const machines: LibraryLab[] = []
    const programs = path.join(sshLab.home, 'programs')
    fs.mkdirSync(programs)

    function script(name: string, ...lines: readonly string[]): string {
        const file = path.join(programs, name)
        fs.writeFileSync(file, ['#!/bin/sh', ...lines, ''].join('\n'), {mode: 0o755})
        return file
    }

    /** From here on the folder is removed in the end, whatever happens to the machine. */
    function registered(lab: LibraryLab): LibraryLab {
        machines.push(lab)
        return lab
    }

    function placesOf(lab: LibraryLab, name: string): Pick<LabMachine, 'config' | 'peer'> {
        const config = path.join(lab.root, 'config.json')
        const program = script(name, `SAMPLE_LIBRARY_CONFIG='${config}' exec '${process.execPath}' '${main}' "$@"`)
        return {config, peer: {address: name, program}}
    }

    function madeOf(lab: LibraryLab, name: string): LabMachine {
        const places = placesOf(lab, name)
        fs.writeFileSync(places.config, `${JSON.stringify({version: 1, folder: lab.folder})}\n`)
        const id = machineOf(lab)
        return {
            ...lab, name, id, ...places,
            journal: () => openJournal(runner, journalOf(lab), {id, name}, () => new Date()),
        }
    }

    return {
        sshLab, ssh: sshLab.ssh, script,
        async machine(name, files = {}, folder = ODD_FOLDER) {
            const lab = registered(createLibraryLab(folder))
            await lab.init(files)
            // Nothing here has to survive a power cut, and waiting for the disk is most of the time a change takes.
            execFileSync('git', [`--git-dir=${journalOf(lab)}`, 'config', 'core.fsync', 'none'])
            return madeOf(lab, name)
        },
        twin: (of, name) => madeOf(registered(createTwin(of, name)), name),
        newcomer(name, folder = ODD_FOLDER) {
            const lab = registered(createLibraryLab(folder))
            fs.rmdirSync(lab.folder)
            return {
                ...lab, name, ...placesOf(lab, name),
                get id() {
                    return machineOf(lab)
                },
                journal: () => openJournal(runner, journalOf(lab), {id: machineOf(lab), name}, () => new Date()),
            }
        },
        link: (from, to) => createPeerLink(to.peer, from.id, {runner, ssh: sshLab.ssh}),
        async cleanUp() {
            try {
                await sshLab.stop()
            } finally {
                machines.forEach(lab => lab.cleanUp())
            }
        },
    }
}
