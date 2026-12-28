import {Stats} from "node:fs"
import {lstat, mkdir, readFile, realpath, stat} from "node:fs/promises"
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
    /** The note of the files that the change now being made records. */
    readonly recorded: string
    readonly lock: string
    /** The file that holds this machine's id, name and role. */
    readonly machine: string
    /** The other machines that this one knows. */
    readonly peers: string
    readonly archived: string
    readonly incoming: string
    /** The list of stored audio that was found damaged. */
    readonly damaged: string
    /** Lasts for a whole sync, unlike `lock`. */
    readonly syncLock: string
    /** Only there while this machine has not finished joining the library. */
    readonly joining: string
}

/** Where everything is within a data folder, also one that is still being made. */
export function dataLayout(data: string): Omit<Layout, 'folder'> {
    return {
        data,
        journal: path.join(data, 'journal'),
        store: path.join(data, 'store'),
        staging: path.join(data, 'staging'),
        aside: path.join(data, 'aside'),
        state: path.join(data, 'folder-state'),
        recorded: path.join(data, 'recorded-files'),
        lock: path.join(data, 'lock'),
        machine: path.join(data, 'machine.json'),
        peers: path.join(data, 'peers.json'),
        archived: path.join(data, 'archived'),
        incoming: path.join(data, 'incoming'),
        damaged: path.join(data, 'damaged-audio'),
        syncLock: path.join(data, 'sync.lock'),
        joining: path.join(data, 'joining.json'),
    }
}

/** Where everything for a sample folder lives. */
export function layoutFor(folder: string): Layout {
    if (!path.isAbsolute(folder) || path.resolve(folder) === path.parse(folder).root) {
        throw new ManagerError('BAD_PATH',
            `The sample folder must be an absolute path below the root, not ${JSON.stringify(folder)}`, [folder])
    }
    const resolved = path.resolve(folder)
    return {folder: resolved, ...dataLayout(`${resolved}.library-data`)}
}

function noFolder(folder: string): ManagerError {
    return new ManagerError('FOLDER_UNAVAILABLE',
        `There is no sample folder at ${folder}. If it is on another disk, connect that first`, [folder])
}

export function onOtherDisk(folder: string, data: string): ManagerError {
    return new ManagerError('FOLDER_UNAVAILABLE', `${folder} and ${data} are on different disks. Files are moved `
        + 'between them by renaming, so both must be on one', [folder, data])
}

/** Null if there is nothing, or only a link that leads nowhere. Nor is there anything at a path that is too long. */
export async function statsIfAny(look: (file: string) => Promise<Stats>, file: string): Promise<Stats | null> {
    try {
        return await look(file)
    } catch (e) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(errorCode(e) ?? '')) {
            return null
        }
        throw e
    }
}

/** The layout for an existing folder, by its real path even if it was given as a link. */
export async function findFolder(folder: string): Promise<Layout> {
    if (!(await statsIfAny(stat, folder))?.isDirectory()) {
        throw noFolder(folder)
    }
    return layoutFor(await realpath(folder))
}

/** Refuses if the sample folder or its data cannot be used now. Writes nothing. */
export async function requireLibrary({folder, data}: Layout): Promise<void> {
    // Not through a link: the data belongs to the folder that was here.
    const found = await statsIfAny(lstat, folder)
    if (!found?.isDirectory()) {
        throw noFolder(folder)
    }
    const beside = await statsIfAny(stat, data)
    if (!beside?.isDirectory()) {
        throw new ManagerError('NO_LIBRARY', `${folder} is not a library yet: there is no ${data}`, [folder])
    }
    if (beside.dev !== found.dev) {
        throw onOtherDisk(folder, data)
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
