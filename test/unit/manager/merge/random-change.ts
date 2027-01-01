/** Random changes as an owner might ask for, and the ways in which random machines part and meet. */
import {isDeepStrictEqual} from "node:util"
import {onlyHeld, Rules, withHeld} from "@/manager/holding/rules"
import {ancestors, findClashes, isUnder, pathKey, rebase} from "@/manager/paths"
import {Content, LibraryPath, SampleRecord} from "@/manager/types"
import {State} from "./merge-fixtures"
import {pick, Random} from "./random-library"
import {HIGH, LOW, MIDDLE} from "./show-fixtures"

// Some differ only in case, accents or how the accent is spelled; some are files where others need a folder.
const PATHS: readonly LibraryPath[] = ['a.wav', 'A.wav', 'é.wav', 'É.wav', 'D', 'D/a.wav', 'd/A.wav', 'D/b.wav',
    'É/a.wav', 'é/D/b.wav', 'é']
// Two with the same first digits.
export const CONTENTS: readonly Content[] = [LOW, MIDDLE, HIGH, {hash: HIGH.hash.replace(/0$/, '1'), size: 13},
    {hash: 'd'.repeat(64), size: 14}]

/** The folders that a machine is to hold from now on, or null if it is to hold everything. */
export function randomRules(random: Random, had: Rules | undefined): Rules | null {
    const rules = pick(random, [onlyHeld(['D']), onlyHeld(['D', 'F']), withHeld([], ['D'], false), withHeld([], ['F', 'G'], false), [], []])
    // Without rules there is no file, and none can be removed.
    return rules.length > 0 ? rules : had === undefined ? onlyHeld(['G']) : null
}

/** What the owner asks for on one machine, or nothing if it cannot be done there. */
export function randomChange(random: Random, {shown}: State, number: number): {kind: string, wanted: SampleRecord[]} | null {
    const all = [...shown.records.values()]
    const live = all.filter(({deleted}) => !deleted)
    const copies = live.filter(({id}) => shown.conflicts.get(id)?.copyOf !== undefined)
    // Few additions once there are some samples, so that machines change the same ones; and often a choice of versions.
    const op = live.length === 0 ? 0 : copies.length > 0 && random(6) === 0 ? 99 : live.length < 2 ? random(100) : 28 + random(72)
    const chosen = live.length ? pick(random, live) : null
    let found: {kind: string, wanted: SampleRecord[]}
    if (op < 33 || chosen === null) {
        // Several share their first digits, so that short names clash.
        const id = `${`${random(6)}`.repeat(8)}-0000-4000-8000-${`${number}`.padStart(12, '0')}`
        found = {kind: 'added', wanted: [{id, path: pick(random, PATHS), content: pick(random, CONTENTS), deleted: false}]}
    } else if (op < 57) {
        found = {kind: 'edited', wanted: [{...chosen, content: pick(random, CONTENTS)}]}
    } else if (op < 70) {
        found = {kind: 'moved', wanted: [{...chosen, path: pick(random, PATHS)}]}
    } else if (op < 78) {
        const [from] = ancestors(pathKey(chosen.path))
        const inside = from === undefined ? [] : live.filter(({path}) => isUnder(path, from))
        const to = pick(random, ['F', 'G'])
        found = {kind: 'folder moved', wanted: inside.map(r => ({...r, path: rebase(r.path, from, to)}))}
    } else if (op < 86) {
        found = {kind: 'deleted', wanted: [{...chosen, deleted: true}]}
    } else if (op < 93) {
        const dead = all.filter(({deleted}) => deleted)
        found = {kind: 'brought back', wanted: dead.length ? [{...pick(random, dead), deleted: false}] : []}
    } else {
        // `rm` of the version shown and `mv` of the copy to its place.
        const copy = copies.length ? pick(random, copies) : null
        const source = shown.records.get(shown.conflicts.get(copy?.id ?? '')?.copyOf ?? '')
        found = {kind: 'version chosen', wanted: copy && source
            ? [{...source, deleted: true}, {...copy, path: source.path}] : []}
    }
    const wanted = found.wanted.filter(record => !isDeepStrictEqual(record, shown.records.get(record.id)))
    const after = new Map([...shown.records, ...wanted.map(r => [r.id, r] as const)])
    return wanted.length === 0 || findClashes(after.values()).length > 0 ? null : {kind: found.kind, wanted}
}

/** The states that machines have been in, each with those it came from, as git would keep them. */
export function startGraph() {
    const before = new Map<State, ReadonlySet<State>>()
    const of = (state: State) => before.get(state) ?? new Set([state])
    return {
        add: (state: State, ...parents: readonly State[]) =>
            void before.set(state, new Set([state, ...parents.flatMap(parent => [...of(parent)])])),
        has: (state: State, earlier: State): boolean => of(state).has(earlier),
        /** Whether two states parted at more than one point. */
        isCrissCross(a: State, b: State): boolean {
            const shared = [...of(a)].filter(state => of(b).has(state))
            return shared.filter(x => !shared.some(y => y !== x && of(y).has(x))).length > 1
        },
    }
}
