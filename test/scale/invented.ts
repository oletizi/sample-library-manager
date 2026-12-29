/**
 * An invented sample library that can be worked out again from a seed, and the comparison of a folder with it.
 * Nothing here asks the library under measurement what a folder should hold.
 */
import {createHash} from "node:crypto"
import {mkdir, readdir, readFile, writeFile} from "node:fs/promises"
import path from "node:path"
import {mapLimited} from "@/manager/files"

export const FILE_SIZE = 4096
/** The top folder that holds 70% of the samples. */
export const BIG_FOLDER = 'Drum Machines'

const OTHER_FOLDERS = ['Café Loops', 'Field Recordings', 'Voix et Chœurs']
const GROUPS = ['Vintage Kits', 'Été', 'Übersee', 'Synth', 'Tape', 'Señal']
const DETAILS = ['Dry', 'Wet Room', 'Processed', 'Naïve Takes', 'Live']
const NAMES = ['kick', 'snare', 'closed hat', 'tôm', 'cloche à vache', 'bass stab']
const GROUP_COUNT = 40
const DETAIL_COUNT = 25
const FILES_AT_ONCE = 32
const EXAMPLES = 3

/** For each path the number of its content. */
export type Expected = Map<string, number>

/** Numbers from 0 up to 1 that depend only on the seed and the index. */
function draws(seed: number, index: number): readonly number[] {
    const bytes = createHash('sha256').update(`${seed}:path:${index}`).digest()
    return [0, 4, 8, 12, 16].map(at => bytes.readUInt32BE(at) / 2 ** 32)
}

/** Few of the choices get most of the files. */
function uneven(draw: number, choices: number): number {
    return Math.floor(draw ** 3 * choices)
}

function pick(names: readonly string[], at: number): string {
    return names[at % names.length]
}

function pathOfIndex(seed: number, index: number): string {
    const [top, group, detail, name] = draws(seed, index)
    const first = index % 10 < 7 ? BIG_FOLDER : pick(OTHER_FOLDERS, uneven(top, OTHER_FOLDERS.length))
    const second = uneven(group, GROUP_COUNT)
    const third = uneven(detail, DETAIL_COUNT)
    return [first, `${pick(GROUPS, second)} ${second}`, `${pick(DETAILS, third)} ${third}`,
        `${pick(NAMES, Math.floor(name * NAMES.length))} ${index}.wav`].join('/').normalize('NFC')
}

/** Every twentieth file has the content of an earlier one, as real libraries have duplicates. */
function contentOfIndex(seed: number, index: number): number {
    if (index % 20 !== 19) {
        return index
    }
    const earlier = Math.floor(draws(seed, index)[4] * index)
    return earlier % 20 === 19 ? earlier - 1 : earlier
}

export function invent(seed: number, count: number): Expected {
    const files: Expected = new Map()
    for (let index = 0; index < count; index++) {
        files.set(pathOfIndex(seed, index), contentOfIndex(seed, index))
    }
    return files
}

export function bytesOf(seed: number, content: number): Buffer {
    return createHash('shake256', {outputLength: FILE_SIZE}).update(`${seed}:${content}`).digest()
}

export async function writeInvented(folder: string, seed: number, files: Expected,
    progress: (done: number) => void): Promise<void> {
    const folders = new Map<string, Promise<unknown>>()
    let done = 0
    await mapLimited([...files], FILES_AT_ONCE, async ([name, content]) => {
        const file = path.join(folder, name)
        const parent = path.dirname(file)
        const made = folders.get(parent) ?? mkdir(parent, {recursive: true})
        folders.set(parent, made)
        await made
        await writeFile(file, bytesOf(seed, content), {flag: 'wx'})
        progress(++done)
    })
}

/** What a folder holds: its plain files, and whatever else than them and the folders that lead to them. */
interface Held {
    readonly files: string[]
    readonly wrong: string[]
}

async function look(folder: string, held: Held, isLeft: (name: string) => boolean, below = ''): Promise<void> {
    const entries = await readdir(path.join(folder, below), {withFileTypes: true})
    if (below !== '' && entries.every(entry => entry.isFile() && entry.name === '.DS_Store')) {
        held.wrong.push(`empty folder ${JSON.stringify(below)}`)
    }
    for (const entry of entries) {
        const name = below === '' ? entry.name : `${below}/${entry.name}`
        if (entry.isDirectory()) {
            await look(folder, held, isLeft, name)
        } else if (!entry.isFile()) {
            held.wrong.push(`neither a folder nor a plain file: ${JSON.stringify(name)}`)
        } else if (entry.name !== '.DS_Store' && !isLeft(entry.name)) {
            held.files.push(name)
        }
    }
}

/** What differs between two lists of names, or null if they hold the same ones. */
export function differingNames(found: readonly string[], wanted: Iterable<string>): string | null {
    const left = new Set(wanted)
    const extra = found.filter(name => !left.delete(name))
    if (extra.length === 0 && left.size === 0) {
        return null
    }
    const some = (names: readonly string[]): string => `${names.length} ${JSON.stringify(names.slice(0, EXAMPLES))}`
    return `not there: ${some([...left])}; not wanted: ${some(extra)}`
}

/**
 * What differs between the folder and the expectation, or null if it holds exactly the expected paths, as plain
 * files with the expected content, and no empty folder. Files whose name `isLeft` accepts are not looked at.
 */
export async function differences(folder: string, seed: number, expected: Expected,
    isLeft: (name: string) => boolean = () => false): Promise<string | null> {
    const held: Held = {files: [], wrong: []}
    await look(folder, held, isLeft)
    const {files: names, wrong: entries} = held
    if (entries.length > 0) {
        return `${entries.length} wrong entries, such as ${entries.slice(0, EXAMPLES).join('; ')}`
    }
    const byName = new Map(names.map(name => [name.normalize('NFC'), name]))
    if (byName.size !== names.length) {
        return 'two files have the same name in NFC'
    }
    const wrongNames = differingNames([...byName.keys()], expected.keys())
    if (wrongNames !== null) {
        return wrongNames
    }
    const same = await mapLimited([...byName], FILES_AT_ONCE, async ([name, onDisk]) => {
        const content = expected.get(name)
        return content !== undefined && bytesOf(seed, content).equals(await readFile(path.join(folder, onDisk)))
    })
    const wrong = [...byName.keys()].filter((_, index) => !same[index])
    return wrong.length === 0 ? null
        : `${wrong.length} files have other content, such as ${JSON.stringify(wrong.slice(0, EXAMPLES))}`
}
