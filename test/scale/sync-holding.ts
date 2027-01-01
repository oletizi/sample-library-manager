/** The part of the sync measurement in which a machine lets go of 70% of the library, beside one that keeps all of it. */
import {chmod, mkdir, writeFile} from "node:fs/promises"
import path from "node:path"
import {createHash} from "node:crypto"
import {ApplyResult, initLibrary, Operation, SyncReport} from "@/main"
import {mapLimited} from "@/manager/files"
import {layoutFor} from "@/manager/layout"
import {BIG_FOLDER, bytesOf, differences, Expected, FILE_SIZE, invent, writeInvented} from "./invented"
import {Machine, Machines} from "./machines"
import {Report, unequal} from "./report"
import {Options} from "./script"
import {syncDifference} from "./sync-pair"

const MOVED_FOLDER = 'Beat Machines'
/** How often the steps are done that are compared with each other. */
const ROUNDS = 3
/** One in so many of the released files is damaged in the archive, for the sync in which it cannot confirm all. */
const DAMAGED = 10
const FILES_AT_ONCE = 32

const isInBig = (name: string): boolean => name.startsWith(`${BIG_FOLDER}/`)

/** What is to come of a sync apart from what `syncDifference` compares. */
interface Leaving {
    readonly released: number
    readonly stillLeaving: number
    readonly unconfirmed: number
}
const NOTHING_LEAVES: Leaving = {released: 0, stillLeaving: 0, unconfirmed: 0}

/** `unconfirmed` counts samples and not contents. */
function leavingDifference({released, stillLeaving, notConfirmed, notRemoved}: SyncReport, wanted: Leaving): string | null {
    return unequal([released.files, stillLeaving.files, notConfirmed.length, notRemoved.length],
        [wanted.released, wanted.stillLeaving, wanted.unconfirmed, 0])
}

export async function measureHolding(machines: Machines, {count, seed}: Options, {step, compare, verdict}: Report): Promise<void> {
    const [archive, whole, partial] = [await machines.machine('archive'), await machines.machine('whole'), await machines.machine('partial')]
    const expected = invent(seed, count)
    const big = [...expected].filter(([name]) => isInBig(name))
    const kept: Expected = new Map([...expected].filter(([name]) => !isInBig(name)))
    // What another folder has too stays in the store.
    const inKept = new Set(kept.values())
    const leaving = [...new Set(big.map(([, content]) => content))].filter(content => !inKept.has(content))

    await mkdir(archive.folder)
    await writeInvented(archive.folder, seed, expected, () => undefined)
    await step('holding: init', () => initLibrary(archive.folder, {machineName: 'archive', acceptDoubleSpace: true}, machines.deps),
        () => `${count} samples`)
    for (const machine of [whole, partial]) {
        await step(`holding: copy the machine as ${machine.name} (not the library)`, () => machines.copy(archive, machine), () => 'copied')
    }
    await (await archive.open()).setArchive(true)

    // Each step opens the library anew, as each command does.
    const syncing = (name: string, machine: Machine, affected = 0, wanted: Leaving = NOTHING_LEAVES, sent = 0): Promise<SyncReport> =>
        step(name, async () => (await machine.open()).sync(), report => {
            const audioSent = report.machines.map(outcome => outcome.audioSent)
            const others = {...report, machines: report.machines.map(outcome => ({...outcome, audioSent: 0}))}
            return `${report.affected} samples changed, ${report.released.files} files let go of, ${verdict(name,
                syncDifference(others, affected, 1) ?? unequal(audioSent, [sent]) ?? leavingDifference(report, wanted))}`
        })
    const statusOf = (name: string, machine: Machine, stillLeaving = 0): Promise<unknown> => {
        const notHeld = machine === partial ? big.length : 0
        return step(name, async () => (await machine.open()).status(), ({samples, bytes, pending, waiting, scan, sharing, notHeld: away}) =>
            verdict(name, unequal(
                [samples, bytes, away.samples, pending, waiting.length, scan.edited.length, scan.unknown.length, scan.missing.length,
                    sharing.notArchived?.length, sharing.missing.length, sharing.stillLeaving.files],
                [count, count * FILE_SIZE, notHeld, false, 0, 0, 0, 0, 0, 0, stillLeaving])))
    }
    /** The two machines take turns, so that whatever else the computer does concerns both. */
    const compared = async (when: string): Promise<void> => {
        for (let round = 1; round <= ROUNDS; round++) {
            for (const [machine, what] of [[whole, 'holds all'], [partial, 'holds 30%']] as const) {
                await statusOf(`${when}: status, ${what}, ${round} of ${ROUNDS}`, machine)
            }
        }
        for (let round = 1; round <= ROUNDS; round++) {
            for (const [machine, what] of [[whole, 'holds all'], [partial, 'holds 30%']] as const) {
                await syncing(`${when}: sync with nothing to do, ${what}, ${round} of ${ROUNDS}`, machine)
            }
        }
    }
    const change = async (machine: Machine, operation: Operation): Promise<ApplyResult> => {
        const library = await machine.open()
        return library.apply(await library.plan(operation))
    }
    const release = (name: string, machine: Machine): Promise<ApplyResult> =>
        step(name, () => change(machine, {kind: 'release', folders: [BIG_FOLDER]}), ({affected, kept: left, missing}) =>
            `${affected} samples, ${verdict(name, unequal([affected, left.length, missing.length], [big.length, 0, 0]))}`)

    for (const machine of [whole, partial]) {
        await (await machine.open()).connect(archive.peer)
        await syncing(`first sync with the archive, ${machine.name}`, machine)
    }

    await release('release of 70%', partial)
    await compare('compare the folder after the release', () => differences(partial.folder, seed, kept))
    for (let round = 1; round <= ROUNDS; round++) {
        await statusOf(`status while that waits to go, ${round} of ${ROUNDS}`, partial, leaving.length)
    }
    await syncing('sync that lets go of 70%', partial, 0, {...NOTHING_LEAVES, released: leaving.length})
    await compared('history of single changes')

    const move = await change(archive, {kind: 'move', from: BIG_FOLDER, to: MOVED_FOLDER})
    await syncing('sync after the other machine moved 70%, holds all', whole, big.length)
    await syncing('sync after the other machine moved 70%, holds 30%', partial)
    await compare('compare the folder after that move', () => differences(partial.folder, seed, kept))
    await change(archive, {kind: 'undo', change: move.change})
    await syncing('sync after it was moved back, holds all', whole, big.length)
    await syncing('sync after it was moved back, holds 30%', partial)
    await compared('history with 70% moved there and back')

    // On each machine another sample gets a new name in each round, so that every sync finds a history that has parted from its own.
    const names = [...kept.keys()]
    const shown = new Map([whole, partial].map(machine => [machine, new Map(kept)]))
    for (let round = 1; round <= ROUNDS; round++) {
        for (const [index, machine] of [archive, whole, partial].entries()) {
            const from = names[3 * round + index]
            const to = `${path.posix.dirname(from)}/moved ${path.posix.basename(from)}`
            await change(machine, {kind: 'move', from, to})
            for (const files of machine === archive ? shown.values() : [shown.get(machine)]) {
                const content = files?.get(from)
                if (files === undefined || content === undefined) {
                    throw new Error(`There is no sample ${from}`)
                }
                files.delete(from)
                files.set(to, content)
            }
        }
        await syncing(`sync of histories that have parted, holds all, ${round} of ${ROUNDS}`, whole, 1)
        await syncing(`sync of histories that have parted, holds 30%, ${round} of ${ROUNDS}`, partial, 1)
    }

    const damaged = leaving.filter((_, index) => index % DAMAGED === 0)
    const isDamaged = new Set(damaged)
    await mapLimited(damaged, FILES_AT_ONCE, async content => {
        const hash = createHash('sha256').update(bytesOf(seed, content)).digest('hex')
        const file = path.join(layoutFor(archive.folder).store, hash.slice(0, 2), hash)
        await chmod(file, 0o644)
        await writeFile(file, Buffer.alloc(FILE_SIZE))
    })
    await release('release of 70% on the other machine', whole)
    await syncing('sync that lets go, a tenth damaged in the archive', whole, 0, {
        released: leaving.length - damaged.length, stillLeaving: damaged.length,
        unconfirmed: big.filter(([, content]) => isDamaged.has(content)).length,
    })
    await syncing('the next one, which sends that tenth and lets go of it', whole, 0, {...NOTHING_LEAVES, released: damaged.length}, damaged.length)
    for (const [machine, files] of shown) {
        await compare(`compare the folder of ${machine.name} at the end`, () => differences(machine.folder, seed, files))
    }
}
