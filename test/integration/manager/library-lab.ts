/** A temporary place for a sample library, for the tests of the API. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {CommandRunner, createCommandRunner} from "@/manager/process"
import {ApplyResult, ApplyStep, initLibrary, LibraryDeps, openLibrary, SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {hashOf} from "./sample-folder"

export type Contents = Record<string, string>

export interface LibraryLab {
    /** The temporary folder that holds everything, by its real path. */
    readonly root: string
    readonly folder: string
    readonly data: string
    /** Writes a file with a modification time of its own, long enough ago to be settled. */
    write(name: string, content: string): void
    /** Writes a file outside the library and returns its absolute path. */
    writeOutside(name: string, content: string): string
    /** Changes a file but keeps its size and time. The content must be as long as the old one. */
    editSecretly(name: string, content: string): void
    read(name: string): string
    remove(name: string): void
    has(name: string): boolean
    /** Every file in the sample folder with its content. */
    snapshot(): Contents
    isStored(content: string): boolean
    /** Everything beside the sample folder that a library made there. */
    traces(): string[]
    init(files?: Contents, deps?: Partial<LibraryDeps>): Promise<SampleLibrary>
    open(deps?: Partial<LibraryDeps>): Promise<SampleLibrary>
    cleanUp(): void
}

export const runner: CommandRunner = createCommandRunner()

export function depsWith(changed: Partial<LibraryDeps> = {}): LibraryDeps {
    return {runner, now: () => new Date(), settleMs: 5000, onStep: () => undefined, ssh: ['ssh'], ...changed}
}

/** Free space as on a disk where every copy takes its own, whatever else happens on the real one. */
export function takingSpace(): (dir: string) => Promise<number> {
    let free = 2 ** 40
    return async () => free -= 64 * 1024 * 1024
}

export function stoppingAt(step: ApplyStep): Partial<LibraryDeps> {
    return {
        onStep: reached => {
            if (reached === step) {
                throw new Error('stop')
            }
        },
    }
}

/** Waits for work that stoppingAt ends, and fails if it does not. */
export async function stopped(work: Promise<unknown>): Promise<void> {
    const failure: unknown = await work.then(() => null, e => e)
    if (!isStop(failure)) {
        throw failure ?? new Error('It was not stopped')
    }
}

/** Whether this is the error of stoppingAt, as it is or as the cause of a change that was not finished. */
export function isStop(error: unknown): boolean {
    return error instanceof ManagerError
        ? error.code === 'RECORDED_NOT_APPLIED' && error.details[0] === 'stop'
        : error instanceof Error && error.message === 'stop'
}

/** The error the work is refused with. */
export async function refusal(work: Promise<unknown>): Promise<ManagerError> {
    try {
        await work
    } catch (e) {
        if (e instanceof ManagerError) {
            return e
        }
        throw e
    }
    throw new Error('It was not refused')
}

/** Plans and applies. */
export async function carryOut(library: SampleLibrary, operation: Operation): Promise<ApplyResult> {
    return library.apply(await library.plan(operation))
}

/** The live samples as a map of path to content hash. */
export async function listed(library: SampleLibrary): Promise<Contents> {
    return Object.fromEntries((await library.list()).map(({path: name, content}) => [name, content.hash]))
}

export function hashes(contents: Contents): Contents {
    return Object.fromEntries(Object.entries(contents).map(([name, content]) => [name, hashOf(content)]))
}

export function filesIn(dir: string): Contents {
    const names = fs.readdirSync(dir, {recursive: true, encoding: 'utf8'}).sort()
        .filter(name => fs.lstatSync(path.join(dir, name)).isFile())
    return Object.fromEntries(names.map(name => [name.normalize('NFC'), fs.readFileSync(path.join(dir, name), 'utf8')]))
}

export function createLibraryLab(name = 'Samples'): LibraryLab {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'library-')))
    const folder = path.join(root, name)
    const data = `${folder}.library-data`
    fs.mkdirSync(folder)
    let seconds = Date.parse('2026-01-01T00:00:00Z') / 1000

    function writeAt(file: string, content: string): void {
        fs.mkdirSync(path.dirname(file), {recursive: true})
        fs.writeFileSync(file, content)
        seconds++
        fs.utimesSync(file, seconds, seconds)
    }

    const at = (name: string): string => path.join(folder, name)
    const write = (name: string, content: string): void => writeAt(at(name), content)
    const open = (deps: Partial<LibraryDeps> = {}): Promise<SampleLibrary> => openLibrary(folder, depsWith(deps))

    return {
        root, folder, data, write, open,
        writeOutside: (name, content) => {
            const file = path.join(root, 'outside', name)
            writeAt(file, content)
            return file
        },
        editSecretly: (name, content) => {
            const {size, mtime} = fs.statSync(at(name))
            fs.writeFileSync(at(name), content)
            fs.utimesSync(at(name), mtime, mtime)
            if (fs.statSync(at(name)).size !== size) {
                throw new Error('The new content must be as long as the old one')
            }
        },
        read: name => fs.readFileSync(at(name), 'utf8'),
        remove: name => fs.rmSync(at(name)),
        has: name => fs.existsSync(at(name)),
        snapshot: () => filesIn(folder),
        isStored: content => {
            const hash = hashOf(content)
            const file = path.join(data, 'store', hash.slice(0, 2), hash)
            return fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content
        },
        traces: () => fs.readdirSync(root).filter(found => found.startsWith(`${name}.`)).sort(),
        init: (files = {}, deps = {}) => {
            Object.entries(files).forEach(([name, content]) => write(name, content))
            return initLibrary(folder, {machineName: 'studio', acceptDoubleSpace: true}, depsWith(deps))
        },
        cleanUp: () => fs.rmSync(root, {recursive: true, force: true}),
    }
}
