/** Which versions of samples no later change has replaced, worked out from the changes alone and not from how the program merges them. */
import {ChangeId, ContentHash, SampleId} from "@/manager/types"
import {LibraryLab} from "../manager/library-lab"
import {blobs, git, lines, MAIN, samples} from "./fleet-reading"

interface Write {
    readonly change: ChangeId
    readonly id: SampleId
    /** What the change made the content; null if it only deleted the sample, brought it back, or settled a conflict. */
    readonly hash: ContentHash | null
}

const NONE = /^0+$/

/** What a change made of a record or a conflict entry, given as its content and state, each null where there is none. */
interface Alteration {
    readonly change: ChangeId
    readonly folder: string
    readonly id: SampleId
    readonly old: ContentHash | null
    readonly hash: ContentHash | null
    readonly was: string | null
    readonly is: string | null
}

/** Every change that an owner has made to samples. Merges are left out: they only bring together. */
function alterationsIn(lab: LibraryLab): readonly Alteration[] {
    const found: {change: ChangeId; file: string; before: string; after: string}[] = []
    let change = ''
    // Without `--full-history`, git passes over a side of which a merge took nothing: just what is looked for here.
    const args = ['log', '--full-history', '--no-merges', '--raw', '--no-abbrev', '--no-renames', '--format=%H', MAIN, '--', 'records', 'conflicts']
    for (const line of lines(git(lab, args))) {
        if (line.startsWith(':')) {
            const [, , before, after, , file] = line.split(/[ \t]/)
            found.push({change, file, before, after})
        } else {
            change = line
        }
    }
    const ids = [...new Set(found.flatMap(({before, after}) => [before, after]).filter(oid => !NONE.test(oid)))]
    const texts = blobs(lab, ids)
    const textOf = new Map(ids.map((oid, index) => [oid, texts[index]]))
    const partOf = (oid: string, part: RegExp): string | null => part.exec(textOf.get(oid) ?? '')?.[1] ?? null
    return found.map(({change: made, file, before, after}): Alteration => {
        const [folder, , , id] = file.split('/')
        const [[old, hash], [was, is]] = [/\ncontent ([0-9a-f]{64}) /, /\nstate (live|deleted)\n/]
            .map(part => [before, after].map(oid => partOf(oid, part)))
        return {change: made, folder, id, old, hash, was, is}
    })
}

/** Every change of what samples hold. */
const writesIn = (lab: LibraryLab): readonly Write[] => alterationsIn(lab).flatMap(({change, folder, id, old, hash, was, is}): Write[] => {
    if (folder === 'conflicts') {
        return [{change, id, hash: null}]
    }
    // A path alone replaces no content.
    return old === hash && was === is ? [] : [{change, id, hash: old === hash || is !== 'live' ? null : hash}]
})

/** For each change that replaced or deleted something, the contents that come back if it is reversed. */
export function replacedBy(lab: LibraryLab): ReadonlyMap<ChangeId, readonly ContentHash[]> {
    const found = new Map<ChangeId, ContentHash[]>()
    for (const {change, folder, old, hash, was, is} of alterationsIn(lab)) {
        if (folder === 'records' && old !== null && was === 'live' && (old !== hash || is !== 'live')) {
            found.set(change, [...found.get(change) ?? [], old])
        }
    }
    return found
}

/** The changes before each one, itself left out. */
function earlierOf(lab: LibraryLab): ReadonlyMap<ChangeId, ReadonlySet<ChangeId>> {
    const earlier = new Map<ChangeId, ReadonlySet<ChangeId>>()
    for (const line of lines(git(lab, ['rev-list', '--topo-order', '--reverse', '--parents', MAIN]))) {
        const [change, ...parents] = line.split(' ')
        earlier.set(change, new Set(parents.flatMap(parent => [parent, ...earlier.get(parent) ?? []])))
    }
    return earlier
}

/** Versions that no later change has replaced, deleted or decided about, and that no sample shows all the same. */
export function hiddenVersions(lab: LibraryLab): readonly Write[] {
    const [writes, earlier] = [writesIn(lab), earlierOf(lab)]
    const shown = new Set(samples(lab).map(({hash}) => hash))
    const bySample = new Map<SampleId, Write[]>()
    writes.forEach(write => bySample.set(write.id, [...bySample.get(write.id) ?? [], write]))
    return writes.filter(({change, id, hash}) => hash !== null && !shown.has(hash)
        && !(bySample.get(id) ?? []).some(other => earlier.get(other.change)?.has(change)))
}
