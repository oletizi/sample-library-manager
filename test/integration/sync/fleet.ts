/**
 * Several machines with one library for a random session: what the test knows of each, and what can happen to a machine as a whole.
 * Each has the compiled program for the others to ask over SSH. What a machine does itself is done through the API or, where it is to
 * be killed, by the program too.
 */
import {execFile, execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {LibraryDeps, SampleLibrary} from "@/manager/sample-library"
import {SyncReport} from "@/manager/sync/types"
import {ChangeId, ContentHash, LibraryPath, SampleId} from "@/manager/types"
import {Contents, runner} from "../manager/library-lab"
import {Random} from "../manager/random"
import {hashOf} from "../manager/sample-folder"
import {compiledCli} from "./compiled-cli"
import {askedIn, notingAsked} from "./fleet-asking"
import {noteLoss} from "./fleet-excuses"
import {headOf} from "./fleet-reading"
import {createRulesModel, Noted, RulesModel} from "./fleet-rules"
import {LabMachine, MachineLab} from "./machine-lab"

/** A file that its owner wrote and has not recorded. */
export interface OwnFile {
    readonly content: string
    /** The sample that was edited, with which the file moves; null for a new file. */
    readonly sample: SampleId | null
    /** What the sample had when it was edited: its audio has to stay as long as the edit does. */
    readonly base: ContentHash | null
}

/** What the test knows of the state of a machine, all of which a backup takes along. */
interface Known {
    /** By their path. */
    readonly own: Map<LibraryPath, OwnFile>
    /** What other programs have left, by its path. */
    readonly metadata: Map<LibraryPath, string>
    /** Samples whose files the owner has removed by hand. They come back with the next change that the folder follows, not before. */
    readonly removed: Set<SampleId>
    /** All audio that was seen sound in its store, without what it has rightly let go of. None of it may ever be lost there. */
    readonly sound: Set<ContentHash>
    /** The same with what it has let go of: an archive has to have all of that in the end. */
    readonly ever: Set<ContentHash>
    /** Audio in its store that the test has damaged. */
    readonly damaged: Set<ContentHash>
    /** What it has written down as held by each archive, by the ID of that. */
    readonly claims: Map<string, ReadonlySet<ContentHash>>
    /** Those of its changes that were ever seen on another machine. */
    readonly shared: Set<ChangeId>
    /** Its last change, when it was last looked at. */
    head: ChangeId | null
}

export interface Station {
    /** Its address too. It stays if the machine is set up again. */
    readonly name: string
    lab: LabMachine
    readonly isArchive: boolean
    /** The machines that it connects to. */
    readonly knows: Set<Station>
    known: Known
    /** Whether anything was stopped halfway on this machine, which may leave refs there for a day. */
    wasStopped: boolean
    /** The audio that its last sync, or its last command, has asked an archive to read, as only that may go. */
    asked: ReadonlySet<ContentHash>
    backup: {readonly dir: string; readonly known: Known} | null
}

export interface Hooks {
    readonly killAt?: number
    /** Counts only steps on files with this in their path. */
    readonly within?: string
    readonly afterwards?: boolean
}

export interface Ended {
    readonly code: number | null
    readonly isKilled: boolean
    readonly said: string
}

export interface Fleet {
    readonly machines: MachineLab
    readonly stations: readonly Station[]
    /** The IDs of machines that are no more. */
    readonly gone: Set<string>
    /** Audio that no other machine had, nor was on its way to one, when a machine was lost or put back. */
    readonly lostWith: Set<ContentHash>
    /** Every content that was ever made, by its hash. */
    readonly texts: Map<ContentHash, string>
    /** Which folders each machine is to have. */
    readonly rules: RulesModel
    /** How much audio was let go of, and what else the checks have counted. */
    readonly counts: Map<string, number>
    count(what: string, by?: number): void
    /** Notes what was typed on a machine for the change that it has made by that. False if it has made none. */
    noteTyped(station: Station, typed: Noted): boolean
    open(station: Station, deps?: Partial<LibraryDeps>): Promise<SampleLibrary>
    /** Through the API. Without `to`, with all that it knows. */
    sync(from: Station, to?: readonly Station[], deps?: Partial<LibraryDeps>): Promise<SyncReport>
    /** Runs the program itself on a machine. */
    run(station: Station, words: readonly string[], hooks?: Hooks): Promise<Ended>
    /** Has the program that others start on the machine killed at a step of the work; tells whether it was. */
    killingThere(station: Station, hooks: Hooks, work: () => Promise<void>): Promise<boolean>
    /** Waits until nothing runs any more that a killed program has started, here or on another machine. */
    quiet(): Promise<void>
    backUp(station: Station): void
    restore(station: Station): void
    /** The machine is lost, and joins the library again as a new one, with these folders or with all. True if the join was killed in between. */
    wipe(station: Station, through: Station, hooks: Hooks, folders?: readonly LibraryPath[]): Promise<boolean>
    /** From here on, it is so much later on all machines. */
    wait(ms: number): void
}

/** How the machines know each other. An archive can be reached from every machine, or can reach it. */
export const SHAPES = ['all know all', 'all know the archive', 'only the archive connects', 'mixed'] as const
export type Shape = typeof SHAPES[number]

const NAMES = ['studio', 'laptop', 'desktop', 'mobile', 'attic']

const copyOf = ({own, metadata, removed, sound, ever, damaged, claims, shared, head}: Known): Known => ({
    own: new Map(own), metadata: new Map(metadata), removed: new Set(removed), sound: new Set(sound), ever: new Set(ever),
    damaged: new Set(damaged), claims: new Map(claims), shared: new Set(shared), head,
})
const nothingKnown = (): Known => ({
    own: new Map(), metadata: new Map(), removed: new Set(), sound: new Set(), ever: new Set(), damaged: new Set(), claims: new Map(),
    shared: new Set(), head: null,
})

/** The first machine is the archive. */
function introduce(stations: readonly Station[], shape: Shape, random: Random): void {
    const [archive, ...others] = stations
    for (const station of others) {
        const isAsking = shape === 'all know the archive' || shape === 'all know all' || (shape === 'mixed' && random.chance(0.6))
        if (isAsking) {
            station.knows.add(archive)
        }
        if (!isAsking || shape === 'all know all' || (shape === 'mixed' && random.chance(0.3))) {
            archive.knows.add(station)
        }
        others.filter(other => other !== station && (shape === 'all know all' || (shape === 'mixed' && random.chance(0.4))))
            .forEach(other => station.knows.add(other))
    }
}

export async function createFleet(machines: MachineLab, random: Random, prefix: string, count: number, shape: Shape,
                                  files: Contents): Promise<Fleet> {
    const main = await compiledCli()
    const {home} = machines.sshLab
    const hooksFile = path.join(__dirname, 'program-hooks.js')
    const gone = new Set<string>()
    const lostWith = new Set<ContentHash>()
    const rules = createRulesModel()
    const counts = new Map<string, number>()
    let [runs, aheadMs] = [0, 0]
    const now = (): Date => new Date(Date.now() + aheadMs)

    // The program takes the first ssh that it finds.
    const bin = path.join(home, 'bin')
    fs.mkdirSync(bin, {recursive: true})
    const [ssh, ...options] = machines.ssh
    const realSsh = execFileSync('/bin/sh', ['-c', `command -v ${ssh}`], {encoding: 'utf8'}).trim()
    fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nexec '${realSsh}' ${options.map(word => `'${word}'`).join(' ')} "$@"\n`, {mode: 0o755})

    const thereHooks = ({name}: Pick<Station, 'name'>): string => path.join(home, `hooks-${name}.json`)
    const hereHooks = ({name}: Pick<Station, 'name'>): string => path.join(home, `hooks-${name}-here.json`)

    function writeHooks(file: string, hooks: Hooks & {readonly asked?: string}): string {
        const count = path.join(home, `steps-${prefix}-${++runs}`)
        fs.writeFileSync(count, '')
        fs.writeFileSync(file, JSON.stringify({...hooks, count, aheadMs}))
        return count
    }

    const hasReached = (count: string, {killAt}: Hooks): boolean => killAt !== undefined && fs.statSync(count).size >= killAt

    /** Replaces the program that the lab has made. */
    function hookIn({name, lab: {config}}: Pick<Station, 'name' | 'lab'>): void {
        machines.script(name, `LAB_HOOKS='${thereHooks({name})}' SAMPLE_LIBRARY_CONFIG='${config}' `
            + `exec '${process.execPath}' --require '${hooksFile}' '${main}' "$@"`)
    }

    const first = await machines.machine(`${prefix}-${NAMES[0]}`, files)
    const stations = Array.from({length: count}, (_, index): Station => {
        const name = `${prefix}-${NAMES[index]}`
        const lab = index === 0 ? first : machines.twin(first, name)
        hookIn({name, lab})
        return {name, lab, isArchive: index === 0, knows: new Set(), known: nothingKnown(), wasStopped: false, asked: new Set(), backup: null}
    })
    introduce(stations, shape, random)

    const open: Fleet['open'] = ({lab}, deps = {}) => lab.open({ssh: machines.ssh, now, ...deps})

    async function connectAll(station: Station): Promise<void> {
        for (const {lab: {peer}} of station.knows) {
            await (await open(station)).connect(peer)
        }
    }

    await (await open(stations[0])).setArchive(true)
    for (const station of stations) {
        await connectAll(station)
    }

    const run: Fleet['run'] = (station, words, hooks = {}) => new Promise(resolve => {
        const {lab} = station
        const file = hereHooks(station)
        const asked = path.join(home, `asked-${prefix}-${++runs}`)
        fs.writeFileSync(asked, '')
        const steps = writeHooks(file, {...hooks, asked})
        execFile(process.execPath, ['--require', hooksFile, main, ...words], {
            cwd: lab.root,
            env: {...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, HOME: lab.root, LAB_HOOKS: file,
                SAMPLE_LIBRARY_CONFIG: lab.config},
        }, (error, stdout, stderr) => {
            station.asked = new Set(askedIn(fs.readFileSync(asked, 'utf8')))
            const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null
            resolve({code, isKilled: code === null && hasReached(steps, hooks), said: `${stdout}${stderr}`})
        })
    })

    async function quiet(): Promise<void> {
        const ours = [home, ...stations.map(({lab}) => lab.root)]
        const running = (): readonly string[] => execFileSync('ps', ['-axww', '-o', 'command='], {encoding: 'utf8', maxBuffer: 2 ** 26})
            .split('\n').filter(line => ours.some(dir => line.includes(dir)) && !line.includes('sshd_config'))
        for (const end = Date.now() + 60_000; running().length > 0; await sleep(20)) {
            if (Date.now() > end) {
                throw new Error(`Still running long after a program was killed:\n${running().join('\n')}`)
            }
        }
    }

    function noteTyped({name, lab}: Station, typed: Noted): boolean {
        const made = rules.unnoted(lab, lab.id, headOf(lab))
        if (made.length > 1) {
            throw new Error(`${name} has made more than one change for what was typed: ${made.join(', ')}`)
        }
        made.forEach(change => rules.note(change, typed))
        return made.length === 1
    }

    const parts = ({lab}: Station): readonly string[] => [lab.folder, lab.data]

    return {
        machines, stations, open, run, quiet, gone, lostWith, rules, counts, noteTyped,
        count: (what, by = 1) => void counts.set(what, (counts.get(what) ?? 0) + by),
        texts: new Map(Object.values(files).map(text => [hashOf(text), text])),
        async sync(from, to = [], deps = {}) {
            const asked = new Set<ContentHash>()
            from.asked = asked
            const noting = notingAsked(deps.runner ?? runner, contents => contents.forEach(hash => asked.add(hash)))
            return (await open(from, {...deps, runner: noting})).sync({machines: to.map(({name}) => name)})
        },
        async killingThere(station, hooks, work) {
            const steps = writeHooks(thereHooks(station), hooks)
            try {
                await work()
            } finally {
                writeHooks(thereHooks(station), {})
            }
            return hasReached(steps, hooks)
        },
        backUp(station) {
            const dir = path.join(station.lab.root, 'backup')
            fs.rmSync(dir, {recursive: true, force: true})
            parts(station).forEach(from => fs.cpSync(from, path.join(dir, path.basename(from)), {recursive: true, preserveTimestamps: true}))
            station.backup = {dir, known: copyOf(station.known)}
        },
        restore(station) {
            if (station.backup === null) {
                throw new Error(`There is no backup of ${station.name}`)
            }
            const {dir, known} = station.backup
            // The copy has what was sound or damaged then.
            noteLoss(station, new Set([...known.sound, ...known.damaged]), {stations, lostWith})
            for (const to of parts(station)) {
                fs.rmSync(to, {recursive: true})
                fs.cpSync(path.join(dir, path.basename(to)), to, {recursive: true, preserveTimestamps: true})
            }
            station.known = copyOf(known)
        },
        async wipe(station, through, hooks, folders = []) {
            noteLoss(station, new Set(), {stations, lostWith})
            gone.add(station.lab.id)
            fs.rmSync(station.lab.root, {recursive: true})
            const lab = machines.newcomer(station.name)
            Object.assign(station, {lab, known: nothingKnown(), backup: null, wasStopped: false, asked: new Set()})
            hookIn(station)
            const words = ['join', through.name, `--program=${through.lab.peer.program}`, `--to=${lab.folder}`, `--name=${station.name}`,
                '--accept-double-space', ...folders.map(folder => `--hold=${folder}`)]
            const ended = await run(station, words, hooks)
            const {isKilled} = ended
            if (isKilled) {
                station.wasStopped = true
                await quiet()
            }
            // One that was killed as the last thing was done is refused the second time, as the machine is a member.
            const {code, said} = isKilled ? await run(station, words) : ended
            if (code !== 0 && code !== 4 && !(isKilled && said.includes('is a library already'))) {
                throw new Error(`The join did not come to its end${isKilled ? ' when it was run again' : ''}: ${said}`)
            }
            if (folders.length > 0 && !noteTyped(station, {kind: 'hold', folders, only: true})) {
                throw new Error(`${station.name} has joined with some folders, but its history does not tell which`)
            }
            station.knows.add(through)
            await connectAll(station)
            if (station.isArchive) {
                await (await open(station)).setArchive(true)
            }
            return isKilled
        },
        wait(ms) {
            aheadMs += ms
            stations.forEach(station => writeHooks(thereHooks(station), {}))
        },
    }
}
