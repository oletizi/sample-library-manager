/** Machines that let go of stored audio, and what has to be true of that every time. */
import fs from "node:fs"
import path from "node:path"
import {SyncOptions, SyncReport} from "@/manager/sync/types"
import {release} from "../manager/holding-lab"
import {Contents} from "../manager/library-lab"
import {storedAt, withProgram} from "./audio-lab"
import {LabMachine, MachineLab} from "./machine-lab"
import {doOn, FILES, SyncLab} from "./sync-lab"

export const NONE = {files: 0, bytes: 0}

/** How much audio these texts are, each counted once. */
export const amountOf = (...texts: readonly string[]): {files: number; bytes: number} =>
    ({files: texts.length, bytes: texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0)})

export const storedOf = (machine: LabMachine, ...texts: readonly string[]): readonly string[] =>
    texts.filter(text => fs.existsSync(storedAt(machine, text)))

export const setArchive = async (machine: LabMachine, archive: boolean): Promise<void> => (await machine.open()).setArchive(archive)

/** An archive, and a machine that knows it. */
export async function withArchive(lab: SyncLab, files: Contents = FILES): Promise<{studio: LabMachine; laptop: LabMachine}> {
    const pair = await lab.pair(files)
    await setArchive(pair.studio, true)
    return pair
}

/** The same, and the second one has released Drums. */
export async function withoutDrums(lab: SyncLab, files: Contents = FILES): Promise<{studio: LabMachine; laptop: LabMachine}> {
    const pair = await withArchive(lab, files)
    await doOn(pair.laptop, release('Drums'))
    return pair
}

/** Syncs, and requires that `status` tells of just as much waiting audio as the sync did. */
export async function syncAgreed(lab: SyncLab, machine: LabMachine, options?: SyncOptions): Promise<SyncReport> {
    const report = await lab.sync(machine, options)
    expect((await (await machine.open()).status()).sharing.stillLeaving).toEqual(report.stillLeaving)
    return report
}

/** Has the machine know the archive through a program that does this, in the shell, each time before the archive reads. */
export async function whileReading(machines: MachineLab, lab: SyncLab, laptop: LabMachine, studio: LabMachine, ...lines: readonly string[]): Promise<void> {
    await lab.connect(laptop, withProgram(machines, studio, `reading-${studio.name}`,
        'if [ "$2" = confirm ]; then (', ...lines, ') </dev/null >&2 || exit 9; fi', 'exec $real "$@"'))
}

/** A command that the owner types on a machine, for `whileReading`. The words need no quotes. */
export const typedOn = ({peer: {program}}: LabMachine, ...words: readonly string[]): string => `cd / && '${program}' ${words.join(' ')}`

/** The files with which this machine shows whether it shares its store with another one. */
export const marksIn = ({data}: LabMachine): readonly string[] =>
    fs.readdirSync(path.join(data, 'store')).filter(name => name.startsWith('.asking-'))

export const damagedListOf = (machine: LabMachine): string => path.join(machine.data, 'damaged-audio')
