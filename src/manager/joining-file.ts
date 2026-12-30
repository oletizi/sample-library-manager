/** What a join leaves of itself until it is finished, by which it is known again when it is run once more. */
import {lstat, readFile, rm} from "node:fs/promises"
import path from "node:path"
import {shellWord} from "@/manager/addresses"
import {ManagerError} from "@/manager/errors"
import {errorCode, flushPath, replaceFile} from "@/manager/files"
import {CHANGE_ID} from "@/manager/journal/change-meta"
import {dataLayout, Layout, statsIfAny} from "@/manager/layout"
import {isRecordablePath, UUID} from "@/manager/record"
import {isIdentity} from "@/manager/sync/peers"
import {MachineIdentity, PeerAddress} from "@/manager/sync/types"
import {ChangeId, LibraryPath} from "@/manager/types"

export interface Joining {
    readonly version: 2
    /** The ID of this machine, which stays the same however often the join has to be run. */
    readonly id: string
    /** The first change of the library that is joined. */
    readonly library: ChangeId
    /** The machine that it is joined through. */
    readonly machine: MachineIdentity
    readonly address: string
    readonly program: string
    /** What else was asked for when it was last run, so that it can be told how to go on. The older copy is null if none was given. */
    readonly name: string
    readonly audioFrom: string | null
    readonly acceptDoubleSpace: boolean
    /** The folders that this machine is to hold, as they were typed when the join was begun. Null for the whole library. */
    readonly hold: readonly LibraryPath[] | null
}

/** An unfinished join, and the folder that this was found in: the library data, or what is to become that. */
export interface UnfinishedJoin extends Joining {
    readonly dir: string
    /** Whether the library is there already under its name, and only its audio and folder have to be completed. */
    readonly isMember: boolean
}

/** What to do about an unfinished join that is in the way of what was asked for, and why it is. The command is last, to be copied. */
export function aboutUnfinished({folder}: Pick<Layout, 'folder'>, left: UnfinishedJoin, why: string): string {
    const {dir, isMember, machine, address, program, name, audioFrom, acceptDoubleSpace, hold} = left
    // In one piece with its option, a value can begin with a hyphen.
    const again = [
        `sample-library join ${address} --program=${shellWord(program)} --to=${shellWord(folder)} --name=${shellWord(name)}`,
        ...(hold ?? []).map(folder => `--hold=${shellWord(folder)}`),
        ...audioFrom === null ? [] : [`--audio-from=${shellWord(audioFrom)}`],
        ...acceptDoubleSpace ? ['--accept-double-space'] : [],
    ].join(' ')
    return `There is an unfinished join in ${dir}, of the library on ${JSON.stringify(machine.name)} (${address}). ${why}. To give that join `
        + `up, move ${dir}${isMember ? ` and ${folder}` : ''} away first. To go on with it, run: ${again}`
}

/** Where the library data is made. It gets its name only when it is whole. */
export const partialOf = ({data}: Pick<Layout, 'data'>): string => `${data}.partial`

const isChoice = (value: unknown): boolean =>
    Array.isArray(value) && value.length > 0 && value.every(folder => typeof folder === 'string' && isRecordablePath(folder))

function isJoining(value: unknown): value is Joining {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 10
        && 'version' in value && value.version === 2
        && 'id' in value && typeof value.id === 'string' && UUID.test(value.id)
        && 'library' in value && typeof value.library === 'string' && CHANGE_ID.test(value.library)
        && 'machine' in value && isIdentity(value.machine)
        && 'address' in value && typeof value.address === 'string'
        && 'program' in value && typeof value.program === 'string'
        && 'name' in value && typeof value.name === 'string'
        && 'audioFrom' in value && (value.audioFrom === null || typeof value.audioFrom === 'string')
        && 'acceptDoubleSpace' in value && typeof value.acceptDoubleSpace === 'boolean'
        && 'hold' in value && (value.hold === null || isChoice(value.hold))
}

/** Null if there is none. */
async function loadJoining(file: string): Promise<Joining | null> {
    const bad = (reason: string): ManagerError => new ManagerError('BAD_RECORD', `The note of an unfinished join is damaged, ${file}: `
        + `${reason}. Move ${path.dirname(file)} away, and then join again`, [file])
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (e) {
        if (errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR') {
            return null
        }
        throw e
    }
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch (e) {
        throw bad(String(e))
    }
    if (!isJoining(value)) {
        throw bad('it does not have just the keys and types of version 2')
    }
    return value
}

export async function saveJoining(file: string, joining: Joining): Promise<void> {
    await replaceFile(file, handle => handle.writeFile(`${JSON.stringify(joining)}\n`))
}

/** From here on the library is like any other, and a join into its folder is refused. */
export async function dropJoining({joining, data}: Layout): Promise<void> {
    if (await statsIfAny(lstat, joining) !== null) {
        await rm(joining, {force: true})
        await flushPath(data)
    }
}

/** The join into this sample folder that was begun and not finished, or null if there is none. */
export async function unfinishedJoin(layout: Layout): Promise<UnfinishedJoin | null> {
    for (const [dir, isMember] of [[layout.data, true], [partialOf(layout), false]] as const) {
        const joining = await loadJoining(dataLayout(dir).joining)
        if (joining !== null) {
            return {...joining, dir, isMember}
        }
    }
    return null
}
