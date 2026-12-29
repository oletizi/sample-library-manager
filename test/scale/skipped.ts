/** The part of the scale measurement that has a file of another program beside each sample: `Drums/kick.wav.asd`. */
import {mkdir, readFile, utimes, writeFile} from "node:fs/promises"
import path from "node:path"
import {initLibrary, LibraryDeps, openLibrary, SampleLibrary} from "@/main"
import {mapLimited} from "@/manager/files"
import {bytesOf, differences, Expected, FILE_SIZE, invent, writeInvented} from "./invented"
import {Report, unequal} from "./report"
import {Options} from "./script"

const ENDING = '.asd'
const FILES_AT_ONCE = 32
const STATUS_LIMIT = 10

/** One is told from another, so that a mix-up would show. */
const beside = (name: string): string => `made for ${name}`

async function besideDifference(folder: string, names: readonly string[]): Promise<string | null> {
    const same = await mapLimited(names, FILES_AT_ONCE, async name => await readFile(path.join(folder, name + ENDING), 'utf8') === beside(name))
    const wrong = names.filter((_, index) => !same[index])
    return wrong.length === 0 ? null : `${wrong.length} files have other content, such as ${JSON.stringify(wrong.slice(0, 3))}`
}

/** `count` is that of all files, half of which are samples. Each step is measured without the others in the folder first. */
export async function measureSkipped(root: string, {count, seed}: Options, deps: LibraryDeps,
                                     {step, compare, verdict}: Report): Promise<void> {
    const folder = path.join(root, 'With others')
    const samples = Math.floor(count / 2)
    const expected: Expected = invent(seed, samples)
    const names = [...expected.keys()]
    await mkdir(folder)
    await writeInvented(folder, seed, expected, () => undefined)
    await step(`${samples} samples: init`, () => initLibrary(folder, {machineName: 'scale', acceptDoubleSpace: true}, deps),
        () => `${samples} samples`)
    const library = await openLibrary(folder, deps)

    async function look(title: string, content: number): Promise<void> {
        await step(`${title}: status`, () => library.status(), ({samples: found, bytes, pending, waiting, scan}) => verdict(`${title}: status`,
            unequal([found, bytes, pending, ...[waiting, scan.missing, scan.edited, scan.unknown, scan.unsupported].map(list => list.length)],
                [samples, samples * FILE_SIZE, false, 0, 0, 0, 0, 0])), STATUS_LIMIT)
        await recordOne(title, library, content)
    }
    async function recordOne(title: string, into: SampleLibrary, content: number): Promise<void> {
        const [edited] = names
        expected.set(edited, content)
        await writeFile(path.join(folder, edited), bytesOf(seed, content))
        const anHourAgo = new Date(Date.now() - 3600_000)
        await utimes(path.join(folder, edited), anHourAgo, anHourAgo)
        const plan = await step(`${title}: record one edit: plan`, () => into.plan({kind: 'record'}),
            ({deltas, ingests}) => verdict(`${title}: plan`, unequal([deltas.length, ingests.length], [0, 1])))
        await step(`${title}: record one edit: apply`, () => into.apply(plan), ({affected, skipped, kept, missing}) =>
            verdict(`${title}: apply`, unequal([affected, skipped.length, kept.length, missing.length], [1, 0, 0, 0])))
    }

    await look(`${samples} samples alone`, count)
    await compare('compare the folder of samples alone', () => differences(folder, seed, expected))
    await mapLimited(names, FILES_AT_ONCE, name => writeFile(path.join(folder, name + ENDING), beside(name), {flag: 'wx'}))
    await look(`${samples} samples with a skipped file beside each`, count + 1)
    await compare('compare the samples beside skipped files', () => differences(folder, seed, expected, name => name.endsWith(ENDING)))
    await compare('compare the skipped files', () => besideDifference(folder, names))
}
