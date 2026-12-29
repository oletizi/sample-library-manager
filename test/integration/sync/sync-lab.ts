/** Machines that sync with each other, and what is to be true of them afterwards. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {openParts} from "@/manager/library-parts"
import {LibraryDeps, SampleLibrary} from "@/manager/sample-library"
import {loadPeers, savePeers} from "@/manager/sync/peers"
import {MachineOutcome, Peer, SyncOptions, SyncReport} from "@/manager/sync/types"
import {ChangeId, LibraryPath, Operation} from "@/manager/types"
import {Ran, run} from "../cli/cli-lab"
import {carryOut, Contents, depsWith, hashes, listed, runner} from "../manager/library-lab"
import {CLEAN, journalOf} from "../manager/twin-lab"
import {storedAt} from "./audio-lab"
import {LabMachine, MachineLab} from "./machine-lab"

export const FILES: Contents = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}
export const KICK = 'Drums/kick.wav'

/** What is true of a machine with which everything was done. */
export const ALL_DONE = {reached: true, problem: null, audioUnconfirmed: 0, received: true, delivered: true}

export interface SyncLab {
    /** A machine with a new library, which nothing else in the lab has. The names of machines get a number, as each is an address. */
    machine(name: string, files?: Contents): Promise<LabMachine>
    twin(of: LabMachine, name: string): LabMachine
    newcomer(name: string): LabMachine
    /** Two machines with one library that know each other. */
    pair(files?: Contents): Promise<{studio: LabMachine; laptop: LabMachine}>
    open(machine: LabMachine, deps?: Partial<LibraryDeps>): Promise<SampleLibrary>
    /** Has one machine know another. */
    connect(from: LabMachine, ...to: readonly Pick<LabMachine, 'peer'>[]): Promise<void>
    sync(machine: LabMachine, options?: SyncOptions, deps?: Partial<LibraryDeps>): Promise<SyncReport>
    /** Runs the command line of a machine. */
    cli(machine: LabMachine, ...argv: readonly string[]): Promise<Ran>
}

export function createSyncLab(lab: MachineLab): SyncLab {
    let made = 0
    const named = (name: string): string => `${name}-${++made}`
    const open = (machine: LabMachine, deps: Partial<LibraryDeps> = {}): Promise<SampleLibrary> => machine.open({ssh: lab.ssh, ...deps})

    async function connect(from: LabMachine, ...to: readonly Pick<LabMachine, 'peer'>[]): Promise<void> {
        for (const {peer} of to) {
            await (await open(from)).connect(peer)
        }
    }

    return {
        open, connect,
        machine: (name, files = FILES) => lab.machine(named(name), files),
        twin: (of, name) => lab.twin(of, named(name)),
        newcomer: name => lab.newcomer(named(name)),
        async pair(files = FILES) {
            const studio = await lab.machine(named('studio'), files)
            const laptop = lab.twin(studio, named('laptop'))
            await connect(studio, laptop)
            await connect(laptop, studio)
            return {studio, laptop}
        },
        sync: async (machine, options, deps) => (await open(machine, deps)).sync(options),
        cli: (machine, ...argv) =>
            run(argv, {SAMPLE_LIBRARY_CONFIG: machine.config, HOME: machine.root}, {deps: depsWith({ssh: lab.ssh})}),
    }
}

/** What a sync tells of one machine. */
export function outcomeOf(report: SyncReport, {name}: Pick<LabMachine, 'name'>): MachineOutcome {
    const found = report.machines.filter(({address}) => address === name)
    if (found.length !== 1) {
        throw new Error(`${name} is told of ${found.length} times`)
    }
    return found[0]
}

export function expectDone(report: SyncReport): void {
    for (const outcome of report.machines) {
        expect(outcome).toMatchObject(ALL_DONE)
    }
    expect(report).toMatchObject({missing: [], missingOldVersions: [], kept: []})
}

export const headOf = async (machine: LabMachine): Promise<ChangeId> => (await machine.journal()).head()

/** Every ref of its journal with what it is at. */
export const refsOf = (machine: LabMachine): string =>
    execFileSync('git', [`--git-dir=${journalOf(machine)}`, 'for-each-ref', '--format=%(refname) %(objectname)'], {encoding: 'utf8'})

/** All of them have this library, the same history, and a folder that shows it. */
export async function expectSame(files: Contents, ...machines: readonly LabMachine[]): Promise<void> {
    const heads: ChangeId[] = []
    for (const machine of machines) {
        const library = await machine.open()
        expect(machine.snapshot()).toEqual(files)
        expect(await listed(library)).toEqual(hashes(files))
        expect(await library.status()).toMatchObject({pending: false, waiting: [], lastCopies: [], scan: CLEAN})
        heads.push(await headOf(machine))
    }
    expect(new Set(heads).size).toBe(1)
}

export async function add(machine: LabMachine, name: LibraryPath, content: string): Promise<ChangeId> {
    const source = machine.writeOutside(name, content)
    return (await carryOut(await machine.open(), {kind: 'add', sources: [source], into: path.posix.dirname(name)})).change
}

export const doOn = async (machine: LabMachine, operation: Operation): Promise<ChangeId> =>
    (await carryOut(await machine.open(), operation)).change

/** Takes stored audio away, as if it had been lost. */
export const lose = (machine: LabMachine, ...texts: readonly string[]): void =>
    texts.forEach(text => fs.rmSync(storedAt(machine, text), {force: true}))

const layoutOf = async (machine: LabMachine) => (await openParts(machine.folder, runner, () => new Date())).layout

/** Alters what a machine has noted of one that it knows, such as its address. */
export async function changePeer(of: LabMachine, known: LabMachine, changed: Partial<Peer>): Promise<void> {
    const {peers: file} = await layoutOf(of)
    await savePeers(file, (await loadPeers(file)).map(peer => peer.machine.id === known.id ? {...peer, ...changed} : peer))
}

export async function peersOf(of: LabMachine): Promise<readonly Peer[]> {
    return loadPeers((await layoutOf(of)).peers)
}

/** Waits until it is so; fails after half a minute. */
export async function until(isSo: () => boolean, what: string): Promise<void> {
    for (const end = Date.now() + 30_000; !isSo(); await sleep(20)) {
        if (Date.now() > end) {
            throw new Error(`Waited in vain for ${what}`)
        }
    }
}
