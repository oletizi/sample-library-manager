import {conflictName, copyId} from "@/manager/merge/conflict-names"
import {SampleState, SampleWrites, Write} from "@/manager/merge/types"
import {Content, LibraryPath, SampleId} from "@/manager/types"
import {HIGH, LOW, MIDDLE, sample} from "./show-fixtures"

/** A small seeded generator (mulberry32), so that a failure can be run again. */
export function generator(seed: number): (below: number) => number {
    let state = seed
    return below => {
        state = (state + 0x6D2B79F5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
    }
}

export type Random = (below: number) => number
export type Library = Map<SampleId, SampleWrites>

export function pick<T>(random: Random, items: readonly T[]): T {
    return items[random(items.length)]
}

export function shuffled<T>(random: Random, items: Iterable<T>): T[] {
    return [...items].map(item => ({item, at: random(1e9)})).sort((a, b) => a.at - b.at).map(({item}) => item)
}

export const LONG = 'a'.repeat(249)
const PATHS = ['k.wav', 'K.wav', 'Café.wav', 'CAFÉ.wav', 'Cafe.wav', 'straße', 'STRASSE', 'D', 'D/a.wav', 'd/A.wav',
    'É/a.wav', 'é', 'D/a.wav/x', `${LONG}1.wav`, `${LONG}2.wav`]
// Two with the same first digits.
const CONTENTS: readonly Content[] = [LOW, MIDDLE, HIGH, {hash: HIGH.hash.replace(/0$/, '1'), size: 13}]
// Several share their first digits, so that short names clash.
const IDS = Array.from({length: 9}, (_, n) => `${`${n % 4}`.repeat(8)}-0000-4000-8000-00000000000${n}`)

/** One write, or in one of `oneIn` cases several. */
export function randomWrites<T>(random: Random, value: () => T, oneIn = 3): readonly Write<T>[] {
    const count = random(oneIn) ? 1 : 2 + random(2)
    const changes = shuffled(random, ['1', '2', '3', '4', '5']).slice(0, count)
    // The change of a lone write may be known or not.
    return changes.map(digit => ({value: value(), change: count === 1 && random(2) ? null : digit.repeat(40)}))
}

export function randomContent(random: Random, among: number): Content {
    return CONTENTS[random(among)]
}

/** A path, or a name that a conflict could be given, spelled in one way or another. */
function randomPath(random: Random, paths: readonly LibraryPath[], ids: readonly SampleId[]): LibraryPath {
    const chosen = pick(random, paths)
    const path = random(4) ? chosen : chosen.toUpperCase()
    if (random(5)) {
        return path
    }
    const id = pick(random, ids)
    const tags = [id.slice(0, 8), id, `${id}-1`, pick(random, CONTENTS).hash.slice(0, 8)]
    const name = conflictName(path, pick(random, tags))
    return [name, name.toUpperCase().normalize('NFC'), `${name}/x.wav`][random(3)]
}

export function randomLibrary(random: Random): Library {
    const ids = shuffled(random, IDS).slice(0, 1 + random(IDS.length))
    // Few paths, so that several samples want the same.
    const paths = shuffled(random, PATHS).slice(0, 1 + random(5))
    // Samples with the ID that a copy of another would have.
    for (let n = random(3); n > 0; n--) {
        ids.push(copyId(pick(random, ids), pick(random, CONTENTS).hash))
    }
    const library: Library = new Map([...new Set(ids)].map(id => [id, {
        path: randomWrites(random, () => randomPath(random, paths, ids)),
        content: randomWrites(random, () => pick(random, CONTENTS)),
        state: randomWrites(random, (): SampleState => random(4) ? 'live' : 'deleted'),
    }]))
    // Now and then every name that one sample would be given first is taken.
    if (random(4) === 0) {
        const id = pick(random, ids)
        const path = pick(random, paths)
        for (const [n, tag] of [id.slice(0, 8), id, `${id}-1`].slice(0, 2 + random(2)).entries()) {
            const name = conflictName(path, tag)
            library.set(`ffffffff-0000-4000-8000-00000000000${n}`, sample(
                {path: random(2) ? name : name.toUpperCase(), content: pick(random, CONTENTS)}))
        }
    }
    return library
}
