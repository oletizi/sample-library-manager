/** What goes wrong between the machines of a random session, and in their stores. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {ContentHash} from "@/manager/types"
import {runner} from "../manager/library-lab"
import {Random} from "../manager/random"
import {overwrite} from "./audio-lab"
import {Fleet, Station} from "./fleet"
import {filesBelow, storedFile} from "./fleet-reading"

/** The ways in which a file can be damaged. All give another content, with the same size or not. */
const DAMAGES: readonly ((content: string) => string)[] = [
    content => `${content[0] === '#' ? '?' : '#'}${content.slice(1)}`, content => content.slice(0, -1), () => '', content => `${content}#`,
    content => content.split('').reverse().join('') + (content.length < 2 ? '#' : ''),
]

/** The command to give as `ssh` when these machines cannot be reached. */
export function without({machines: {sshLab: {home}, ssh}}: Fleet, down: readonly Station[]): readonly string[] {
    const file = path.join(home, `without-${down.map(({name}) => name).join('-')}`)
    const [program, option, config] = ssh
    if (option !== '-F' || ssh.length !== 3) {
        throw new Error(`Not the ssh of the lab: ${ssh.join(' ')}`)
    }
    // The first value that ssh finds counts. Nothing listens on port 1.
    fs.writeFileSync(file, [...down.flatMap(({name}) => [`Host ${name}`, '  Port 1']), 'Host *', `  Include ${config}`, ''].join('\n'), {mode: 0o600})
    return [program, '-F', file]
}

export interface Damaging {
    readonly runner: CommandRunner
    /** The files that were damaged, by machine and path. */
    readonly brought: readonly string[]
    /** The same of those that lay there from an earlier sync, of which this one may tell nothing. */
    readonly leftOver: readonly string[]
    /** All audio that was damaged so on its way to this machine. */
    spoiledOn(machine: Pick<Station, 'name'>): ReadonlySet<ContentHash>
}

/** The audio that has arrived on a machine and was not taken in yet. */
const arrivedOn = ({name: machine, lab}: Station): readonly {name: string; file: string}[] => filesBelow(lab, 'incoming')
    .filter(file => /\/[0-9a-f]{64}$/.test(file) && !file.includes('.adopt'))
    .map(name => ({name: `${machine}: ${name}`, file: path.join(lab.data, 'incoming', name)}))

/** Damages some of what a stopped sync has left on a machine, where it lies. The next sync looks at that before it brings anything. */
export function damageLeft(station: Station, random: Random): number {
    const some = arrivedOn(station).filter(() => random.chance(0.7))
    some.forEach(({file}) => overwrite(file, random.pick(DAMAGES)(fs.readFileSync(file, 'utf8'))))
    return some.length
}

/** Damages audio that rsync has just brought, here or there, before the machine that received it looks at it. */
export function damagingOnTheWay({stations}: Fleet, random: Random): Damaging {
    const arrived = (): readonly {name: string; file: string}[] => stations.flatMap(arrivedOn)
    const earlier = new Set(arrived().map(({name}) => name))
    const [brought, leftOver]: [string[], string[]] = [[], []]
    function damageArrived(): void {
        for (const {name, file} of arrived()) {
            if (random.chance(0.5)) {
                overwrite(file, random.pick(DAMAGES)(fs.readFileSync(file, 'utf8')))
                const those = earlier.has(name) ? leftOver : brought
                those.push(name)
            }
        }
    }
    return {
        brought, leftOver,
        spoiledOn: ({name}) => new Set([...brought, ...leftOver].filter(file => file.startsWith(`${name}: `)).map(file => path.basename(file))),
        runner: {
            async run(command, args, options) {
                try {
                    return await runner.run(command, args, options)
                } finally {
                    if (command === 'rsync') {
                        damageArrived()
                    }
                }
            },
        },
    }
}

function damage({lab, known: {damaged}}: Station, hash: ContentHash, how: (content: string) => string): void {
    const file = storedFile(lab, hash)
    overwrite(file, how(fs.readFileSync(file, 'utf8')))
    damaged.add(hash)
}

/** Damages this file in the store of a machine in a way that its size does not tell. */
export const damageSecretly = (station: Station, hash: ContentHash): void => damage(station, hash, DAMAGES[0])

/** Damages this file in the store of a machine in any way. */
export const damageAnyhow = (station: Station, hash: ContentHash, random: Random): void => damage(station, hash, random.pick(DAMAGES))

/** Damages one sound file in the store of a machine, as a bad disk does. Gives its hash, or null if there is none. */
export function damageStored(station: Station, random: Random): ContentHash | null {
    const {sound, damaged} = station.known
    const whole = [...sound].filter(hash => !damaged.has(hash)).sort()
    if (whole.length === 0) {
        return null
    }
    const hash = random.pick(whole)
    damage(station, hash, random.pick(DAMAGES))
    return hash
}

/** The owner has found out with `check`, and puts the audio back from a copy of the disk. */
export function mendStored({lab, known: {damaged}}: Station, {texts}: Fleet): void {
    for (const hash of damaged) {
        const text = texts.get(hash)
        if (text === undefined) {
            throw new Error(`The session has not noted the content ${hash}`)
        }
        overwrite(storedFile(lab, hash), text)
    }
    damaged.clear()
}
