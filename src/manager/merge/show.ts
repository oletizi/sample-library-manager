import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {ConflictEntry, Field, SampleWrites, ShownSamples, Write} from "@/manager/merge/types"
import {isLive, lowestPath, readWrites} from "@/manager/merge/writes"
import {ancestors, pathKey} from "@/manager/paths"
import {Content, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"

/** A live sample, or a copy of one, and the path it is to have if nothing else is in the way. */
interface Claim {
    readonly id: SampleId
    readonly path: LibraryPath
    readonly key: string
    readonly content: Content
    /** Null for a copy, which has no writes of its own. */
    readonly writes: SampleWrites | null
    /** The sample itself, or the one that this is a copy of. */
    readonly source: SampleId
}

/** The same order on every machine, whatever its language. */
function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

/** The writes of a field as a conflict entry has them: by change ID, and a lone one without its change. */
function inOrder<T>(id: SampleId, field: Field, writes: readonly Write<T>[]): readonly Write<T>[] {
    if (writes.length === 1) {
        return writes[0].change === null ? writes : [{value: writes[0].value, change: null}]
    }
    const ordered = [...writes].sort((a, b) => compare(a.change ?? '', b.change ?? ''))
    const isKnown = ordered.every(({change}, index) =>
        change !== null && (index === 0 || change !== ordered[index - 1].change))
    if (ordered.length === 0 || !isKnown) {
        throw new ManagerError('BAD_RECORD',
            `The sample ${id} needs writes of its ${field}, and several must each have a change of their own`, [id])
    }
    return ordered
}

/** The distinct contents, the one to show first. */
function contentsOf({content}: SampleWrites): readonly Content[] {
    if (content.length === 1) {
        return [content[0].value]
    }
    const byHash = new Map(content.map(({value}) => [value.hash, value]))
    return [...byHash.values()].sort((a, b) => compare(a.hash, b.hash))
}

/** Names the writes that the record does not tell, or nothing if it tells them all. */
function entryOf(record: SampleRecord, {path, content, state}: SampleWrites, sameAs?: SampleId): ConflictEntry | null {
    const isPathTold = path.length === 1 && path[0].value === record.path
    const isContentTold = content.length === 1
    const isStateTold = state.length === 1 && (state[0].value === 'deleted') === record.deleted
    if (isPathTold && isContentTold && isStateTold && sameAs === undefined) {
        return null
    }
    return {
        id: record.id,
        ...sameAs === undefined ? {} : {sameAs},
        ...isPathTold ? {} : {path},
        ...isContentTold ? {} : {content},
        ...isStateTold ? {} : {state},
    }
}

/** The ID of the copy with this content. If a sample of the library already is that copy, it is that one's. */
export function findCopy(samples: ReadonlyMap<SampleId, SampleWrites>, source: SampleId, hash: ContentHash): SampleId {
    let id = copyId(source, hash)
    for (let real = samples.get(id); real !== undefined; real = samples.get(id)) {
        if (isLive(real) && real.content.some(({value}) => value.hash === hash)) {
            return id
        }
        id = copyId(id, hash)
    }
    return id
}

/**
 * What the owner sees of a library, worked out only from the writes that no later change has replaced, so that
 * machines with the same writes show the same. Nothing with a live write is out of sight.
 */
export function show(samples: ReadonlyMap<SampleId, SampleWrites>): ShownSamples {
    const records = new Map<SampleId, SampleRecord>()
    const conflicts = new Map<SampleId, ConflictEntry>()

    function add(record: SampleRecord, writes: SampleWrites, sameAs?: SampleId): void {
        records.set(record.id, record)
        const entry = entryOf(record, writes, sameAs)
        if (entry !== null) {
            conflicts.set(record.id, entry)
        }
    }

    const real: Claim[] = []
    const copies: Claim[] = []
    for (const [id, given] of [...samples].sort(([a], [b]) => compare(a, b))) {
        const writes: SampleWrites = {
            path: inOrder(id, 'path', given.path),
            content: inOrder(id, 'content', given.content),
            state: inOrder(id, 'state', given.state),
        }
        const path = lowestPath(writes)
        const [content, ...others] = contentsOf(writes)
        if (!isLive(writes)) {
            add({id, path, content, deleted: true}, writes)
            continue
        }
        real.push({id, path, key: pathKey(path), content, writes, source: id})
        for (const other of others) {
            const copy = findCopy(samples, id, other.hash)
            if (!samples.has(copy)) {
                const beside = conflictName(path, other.hash.slice(0, 8))
                copies.push({id: copy, path: beside, key: pathKey(beside), content: other, writes: null, source: id})
            }
        }
    }
    // Who comes first keeps a contested name.
    const claims = [...real, ...copies.sort((a, b) => compare(a.id, b.id))]

    // Path keys that a made-up name may not have: wanted by a sample, needed as a folder, or made up before.
    const folders = new Set(claims.flatMap(({key}) => ancestors(key)))
    const taken = new Set(folders)
    claims.forEach(({key}) => taken.add(key))

    function freeName({id, path}: Claim): LibraryPath {
        let name = conflictName(path, id.slice(0, 8))
        for (let n = 0; taken.has(pathKey(name)); n++) {
            name = conflictName(path, n === 0 ? id : `${id}-${n}`)
        }
        taken.add(pathKey(name))
        return name
    }

    const keepers = new Map<string, Claim>()
    for (const claim of claims) {
        const {id, path, key, content, writes, source} = claim
        const keeper = keepers.get(key)
        if (keeper === undefined) {
            keepers.set(key, claim)
        } else if (writes !== null && keeper.content.hash === content.hash) {
            add({id, path, content, deleted: true}, writes, keeper.id)
            continue
        }
        const isInTheWay = keeper !== undefined || folders.has(key)
        const record = {id, path: isInTheWay ? freeName(claim) : path, content, deleted: false}
        if (writes === null) {
            records.set(id, record)
            conflicts.set(id, {id, copyOf: source})
        } else {
            add(record, writes)
        }
    }
    return {records, conflicts}
}

/** The samples of a library that are not shown as its own writes would have them. There are none in a sound one. */
export function findMisshown(shown: ShownSamples): readonly SampleRecord[] {
    const expected = show(readWrites(shown))
    const wrong: SampleRecord[] = []
    for (const [id, record] of new Map([...expected.records, ...shown.records])) {
        if (!isDeepStrictEqual(shown.records.get(id), expected.records.get(id))
            || !isDeepStrictEqual(shown.conflicts.get(id), expected.conflicts.get(id))) {
            wrong.push(record)
        }
    }
    return wrong
}
