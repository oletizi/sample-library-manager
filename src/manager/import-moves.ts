/** Which files of an older copy are samples that have moved since, and can be moved to where those files are. */
import {Occupancy} from "@/manager/occupancy"
import {ContentHash, ElsewhereFile, SampleId, SampleRecord, SourceFile} from "@/manager/types"
import {UnrecordedFiles} from "@/manager/unrecorded"

export type NoMove = NonNullable<ElsewhereFile['noMove']>

export interface MovesInput {
    /** The live samples, sorted by path. */
    readonly live: readonly SampleRecord[]
    /** Those that a file of the older copy shows to be where they belong. */
    readonly staying: ReadonlySet<SampleId>
    readonly unrecorded: UnrecordedFiles
}

export interface Moves<F> {
    readonly sampleOf: ReadonlyMap<F, SampleRecord>
    /** Why each of the other files is no move. */
    readonly reasonOf: ReadonlyMap<F, NoMove>
    readonly isMoving: (id: SampleId) => boolean
    /** Where the live samples are once these moves are made. */
    readonly result: Occupancy
}

interface Mover<F> {
    readonly file: F
    readonly sample: SampleRecord
}

/** Gives each file the first sample with its content that is still to be had. */
function pair<F extends SourceFile>(files: readonly F[], {live, staying}: MovesInput): Map<SampleId, Mover<F>> {
    const free = new Map<ContentHash, SampleRecord[]>()
    // From the last path on, so that the first is the one to take from the end.
    for (const sample of [...live].reverse().filter(({id}) => !staying.has(id))) {
        const same = free.get(sample.content.hash)
        if (same) {
            same.push(sample)
        } else {
            free.set(sample.content.hash, [sample])
        }
    }
    const movers = new Map<SampleId, Mover<F>>()
    for (const file of files) {
        const sample = free.get(file.content.hash)?.pop()
        if (sample) {
            movers.set(sample.id, {file, sample})
        }
    }
    return movers
}

/**
 * All moves count as made at once, so that samples can change places. A move to where something stays is dropped. Its sample then
 * stays too, which can drop others in turn. Of two files for one place, the first in the given order has it.
 */
export function findMoves<F extends SourceFile>(files: readonly F[], input: MovesInput): Moves<F> {
    const {live, unrecorded} = input
    const movers = pair(files, input)
    const reasonOf = new Map<F, NoMove>()
    const isMoving = (id: SampleId): boolean => movers.has(id)
    const result = new Occupancy()
    live.filter(({id}) => !isMoving(id)).forEach(({id, path}) => result.add(id, path))
    /** Where the movers are to go. */
    const wanted = new Occupancy()
    movers.forEach(({file}, id) => wanted.add(id, file.path))

    const queue: SampleId[] = []
    const drop = (id: SampleId): void => {
        const mover = movers.get(id)
        if (!mover) {
            return
        }
        const {file, sample} = mover
        movers.delete(id)
        reasonOf.set(file, 'place-taken')
        wanted.remove(id, file.path)
        result.add(id, sample.path)
        // Its files that are edited and not recorded stay with it.
        for (const taken of [sample.path, ...unrecorded.editsOf(id)]) {
            queue.push(...wanted.others(taken))
        }
    }
    const drain = (): void => {
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
            drop(id)
        }
    }
    for (const [id, {file}] of [...movers]) {
        if (!result.isFree(file.path) || unrecorded.blocks(file.path, isMoving)) {
            drop(id)
            drain()
        }
    }
    const given = new Occupancy()
    for (const [id, {file}] of [...movers]) {
        if (!movers.has(id)) {
            continue
        }
        if (given.isFree(file.path)) {
            given.add(id, file.path)
        } else {
            drop(id)
            drain()
        }
    }

    const sampleOf = new Map([...movers.values()].map(({file, sample}) => [file, sample]))
    movers.forEach(({file}, id) => result.add(id, file.path))
    files.filter(file => !sampleOf.has(file) && !reasonOf.has(file)).forEach(file => reasonOf.set(file, 'no-sample-left'))
    return {sampleOf, reasonOf, isMoving, result}
}
