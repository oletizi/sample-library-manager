import {mkdir, readFile} from "node:fs/promises"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {errorCode, replaceFile} from "@/manager/files"

export interface Layout {
    readonly folder: string
    /** `<folder>.library-data`, beside the folder. */
    readonly data: string
    readonly journal: string
    readonly store: string
    readonly staging: string
    readonly aside: string
    readonly state: string
    readonly lock: string
    /** The file that holds this machine's id and name. */
    readonly machine: string
}

/** Where everything for a sample folder lives. */
export function layoutFor(folder: string): Layout {
    if (!path.isAbsolute(folder) || path.resolve(folder) === path.parse(folder).root) {
        throw new ManagerError('BAD_PATH',
            `The sample folder must be an absolute path below the root, not ${JSON.stringify(folder)}`, [folder])
    }
    const resolved = path.resolve(folder)
    const data = `${resolved}.library-data`
    return {
        folder: resolved,
        data,
        journal: path.join(data, 'journal'),
        store: path.join(data, 'store'),
        staging: path.join(data, 'staging'),
        aside: path.join(data, 'aside'),
        state: path.join(data, 'folder-state'),
        lock: path.join(data, 'lock'),
        machine: path.join(data, 'machine.json'),
    }
}

export interface LibraryConfig {
    readonly version: 1
    readonly folder: string
}

/** The config file's name. Nothing is read or written. */
export function configFile(env: NodeJS.ProcessEnv): string {
    if (env.SAMPLE_LIBRARY_CONFIG) {
        return env.SAMPLE_LIBRARY_CONFIG
    }
    if (env.HOME) {
        return path.join(env.HOME, '.config', 'sample-library', 'config.json')
    }
    throw new ManagerError('NO_LIBRARY',
        'Cannot tell where the config file is: set SAMPLE_LIBRARY_CONFIG to its path, or set HOME')
}

function isConfig(value: unknown): value is LibraryConfig {
    return typeof value === 'object' && value !== null
        && Object.keys(value).length === 2
        && 'version' in value && value.version === 1
        && 'folder' in value && typeof value.folder === 'string' && path.isAbsolute(value.folder)
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text)
    } catch {
        return undefined
    }
}

/** Null when there is no config file. */
export async function loadConfig(file: string): Promise<LibraryConfig | null> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (e) {
        if (errorCode(e) === 'ENOENT') {
            return null
        }
        throw e
    }
    const config = parseJson(text)
    if (!isConfig(config)) {
        throw new ManagerError('BAD_RECORD',
            `Bad config file ${file}: expected {"version":1,"folder":"<absolute path>"}`, [file])
    }
    return config
}

export async function saveConfig(file: string, config: LibraryConfig): Promise<void> {
    if (!isConfig(config)) {
        throw new ManagerError('BAD_PATH', `Not a config to save in ${file}: ${JSON.stringify(config)}`, [file])
    }
    await mkdir(path.dirname(file), {recursive: true})
    await replaceFile(file, handle => handle.writeFile(`${JSON.stringify(config)}\n`))
}
