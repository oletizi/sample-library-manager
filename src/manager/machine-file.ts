import {readFile} from "node:fs/promises"
import {ManagerError} from "@/manager/errors"
import {replaceFile} from "@/manager/files"
import {UUID} from "@/manager/record"

/** What this machine knows about itself. */
export interface MachineFile {
    readonly version: 2
    /** Never changes; a machine that is set up again gets a new one. */
    readonly id: string
    readonly name: string
    /** Whether copies on the library's disk share their blocks, as measured when the library was made. */
    readonly sharesBlocks: boolean
    /** Whether this machine is marked to keep every version of all audio. */
    readonly archive: boolean
}

function isMachineFile(value: unknown): value is MachineFile {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 5
        && 'version' in value && value.version === 2
        && 'id' in value && typeof value.id === 'string' && UUID.test(value.id)
        && 'name' in value && typeof value.name === 'string'
        && 'sharesBlocks' in value && typeof value.sharesBlocks === 'boolean'
        && 'archive' in value && typeof value.archive === 'boolean'
}

export async function loadMachine(file: string): Promise<MachineFile> {
    let value: unknown
    try {
        value = JSON.parse(await readFile(file, 'utf8'))
    } catch (e) {
        throw new ManagerError('BAD_RECORD', `Cannot read the machine file ${file}: ${String(e)}`, [file])
    }
    if (typeof value === 'object' && value !== null && 'version' in value && value.version === 1) {
        throw new ManagerError('BAD_RECORD', `The machine file ${file} is from an earlier version of sample-library, `
            + 'whose libraries are not converted', [file])
    }
    if (!isMachineFile(value)) {
        throw new ManagerError('BAD_RECORD',
            `Bad machine file ${file}: expected version 2 with id, name, sharesBlocks and archive`, [file])
    }
    return value
}

export async function saveMachine(file: string, machine: MachineFile): Promise<void> {
    await replaceFile(file, handle => handle.writeFile(`${JSON.stringify(machine)}\n`))
}
