import {ManagerError} from "@/manager/errors"
import {FolderEntry} from "@/manager/folder-state"
import {FolderScan} from "@/manager/folder-scanner"
import {findClashes, pathKey} from "@/manager/paths"
import {DraftPlan, planAdd, planDelete, planMove} from "@/manager/planner"
import {planRecord} from "@/manager/record-planner"
import {Change, RecordDelta, SampleId, SampleRecord} from "@/manager/types"
import {planRedo, planUndo} from "@/manager/undo-planner"
import {CHANGE, edit, hash, inputOf, scanOf, uuid} from "./plan-fixtures"

/** A small seeded generator (mulberry32), so that a failure can be run again. */
function generator(seed: number): (below: number) => number {
    let state = seed
    return below => {
        state = (state + 0x6D2B79F5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
    }
}

const FOLDERS = ['a', 'b', 'A']
const NAMES = ['a', 'b', 'k.wav', 'K.wav']

type Random = (below: number) => number
type Records = ReadonlyMap<SampleId, SampleRecord>

function pick<T>(random: Random, items: readonly T[]): T {
    return items[random(items.length)]
}

function randomPath(random: Random): string {
    const folders = Array.from({length: random(3)}, () => pick(random, FOLDERS))
    return [...folders, pick(random, NAMES)].join('/')
}

function library(random: Random): Records {
    const records = new Map<SampleId, SampleRecord>()
    for (let n = 1; n <= 9; n++) {
        const next = {id: uuid(n), path: randomPath(random), content: {hash: hash(n), size: n},
            deleted: random(5) === 0}
        if (findClashes([...records.values(), next]).length === 0) {
            records.set(next.id, next)
        }
    }
    return records
}

/** One random operation. Its content, where it brings some, is number `content`. */
function operate(random: Random, records: Records, content: number): DraftPlan {
    let next = content * 100
    const input = {...inputOf([...records.values()]), newId: () => uuid(next++)}
    const live = [...records.values()].filter(r => !r.deleted)
    const some = () => {
        const parts = (live.length ? pick(random, live).path : randomPath(random)).split('/')
        return parts.slice(0, 1 + random(parts.length)).join('/')
    }
    switch (random(4)) {
        case 0:
            return planMove({kind: 'move', from: some(), to: random(3) === 0 ? some() : randomPath(random)}, input)
        case 1:
            return planDelete({kind: 'delete', path: some()}, input)
        case 2:
            return planAdd({kind: 'add', sources: ['/in'], into: random(2) ? '' : pick(random, FOLDERS)}, input,
                '/lib', [{source: '/in/x', relative: randomPath(random)}])
        default: {
            const target = live.length ? pick(random, live) : undefined
            const scan = target
                ? {edited: [edit(0, target.path)].map(e => ({path: e.path, base: {...e.base, id: target.id,
                    hash: random(2) ? target.content.hash : hash(0)}}))}
                : {unknown: [randomPath(random)]}
            return planRecord({kind: 'record'}, {...input, scan: {...input.scan, ...scan}},
                path => `/lib/${path}`, new Set())
        }
    }
}

/** What applying a plan does to the records, and the deltas the journal would then report. */
function apply(records: Records, plan: DraftPlan, content: number): {records: Records; deltas: RecordDelta[]} {
    const result = new Map(records)
    const stored = {hash: hash(content), size: content}
    const afters = [...plan.deltas.map(d => d.after), ...plan.ingests.map(i => ({...i.record, content: stored}))]
    const deltas = afters.map(after => ({before: records.get(after.id) ?? null, after}))
    afters.forEach(after => result.set(after.id, after))
    return {records: result, deltas}
}

function liveSet(records: Records): string[] {
    return [...records.values()].filter(r => !r.deleted).map(r => `${r.path} ${r.content.hash}`).sort()
}

/** Names of files in a folder: no two the same, and none a folder of another, exactly as spelled. */
function diskNames(random: Random, records: Records): string[] {
    const names: string[] = []
    for (let n = random(9); n > 0; n--) {
        const known = [...records.values()]
        const name = random(3) === 0 && known.length ? pick(random, known).path
            : random(6) === 0 ? `${randomPath(random)} (edited copy)` : randomPath(random)
        if (!names.some(other => other === name || other.startsWith(`${name}/`) || name.startsWith(`${other}/`))) {
            names.push(name)
        }
    }
    return names
}

function folderScan(random: Random, records: Records): FolderScan {
    const edited: {path: string; base: FolderEntry}[] = []
    const unknown: string[] = []
    const unsupported: string[] = []
    for (const name of diskNames(random, records)) {
        const kind = random(5)
        if (kind === 0) {
            unsupported.push(name)
        } else if (kind === 1) {
            unknown.push(name)
        } else {
            // Mostly the sample of this path, so that edits are in place as often as they are astray.
            const here = [...records.values()].find(r => r.path === name)
            const id = here && random(3) ? here.id : uuid(1 + random(10))
            const base = random(2) ? records.get(id)?.content.hash ?? hash(0) : hash(0)
            edited.push({path: name, base: {id, hash: base, size: 1, mtimeMs: 1}})
        }
    }
    return scanOf({edited, unknown, unsupported})
}

test('record accounts for every file it is about, without clashes or shared names, ids and sources', () => {
    let planned = 0
    let blocked = 0
    for (let seed = 1; seed <= 6000; seed++) {
        const random = generator(seed)
        const records = library(random)
        const scan = folderScan(random, records)
        const onDisk = [...scan.edited.map(e => e.path), ...scan.unknown, ...scan.unsupported]
        const settling = new Set(onDisk.filter(() => random(6) === 0))
        const somewhere = () => {
            const parts = (onDisk.length && random(4) ? pick(random, onDisk) : randomPath(random)).split('/')
            return parts.slice(0, 1 + random(parts.length)).join('/')
        }
        const paths = random(2) ? undefined : Array.from({length: 1 + random(3)}, somewhere)
        const isSelected = (file: string) => paths === undefined
            || paths.some(name => `${pathKey(file)}/`.startsWith(`${pathKey(name)}/`))
        const files = [...scan.edited.map(e => e.path), ...scan.unknown]
        const about = files.filter(isSelected).sort()

        let plan: DraftPlan
        try {
            plan = planRecord(paths ? {kind: 'record', paths} : {kind: 'record'},
                {...inputOf([...records.values()]), scan}, file => `/lib/${file}`, settling)
        } catch (e) {
            const allowed = paths ? ['PATH_TAKEN', 'NOT_FOUND', 'UNSUPPORTED_FILE', 'NOTHING_TO_DO'] : []
            if (about.length === 0) {
                allowed.push('NOTHING_TO_DO')
            }
            expect({seed, code: e instanceof ManagerError && allowed.includes(e.code) ? 'allowed' : e})
                .toEqual({seed, code: 'allowed'})
            continue
        }
        planned++
        blocked += plan.skipped.filter(skip => skip.reason === 'path-taken').length
        const sources = plan.ingests.map(i => i.source.slice('/lib/'.length))
        expect({seed, files: [...sources, ...plan.skipped.map(skip => skip.path)].sort()})
            .toEqual({seed, files: about})
        expect({seed, ids: new Set(plan.ingests.map(i => i.record.id)).size}).toEqual({seed, ids: sources.length})
        const after = apply(records, plan, 50).records
        expect({seed, clashes: findClashes(after.values())}).toEqual({seed, clashes: []})
        for (const [index, {record}] of plan.ingests.entries()) {
            const file = sources[index]
            if (!records.has(record.id) && record.path !== file) {
                const others = onDisk.filter(o => o !== file && pathKey(o) === pathKey(record.path))
                expect({seed, others}).toEqual({seed, others: []})
            }
        }
    }
    expect(planned).toBeGreaterThan(2000)
    expect(blocked).toBeGreaterThan(200)
})

test('undoing the latest change restores the earlier library, and redo the later one', () => {
    let changes = 0
    for (let seed = 1; seed <= 600; seed++) {
        const random = generator(seed)
        let records = library(random)
        for (let step = 1; step <= 12; step++) {
            const content = 100 + step
            let plan: DraftPlan
            try {
                plan = operate(random, records, content)
            } catch (e) {
                if (e instanceof ManagerError && ['PATH_TAKEN', 'BAD_PATH', 'NOTHING_TO_DO', 'NOT_FOUND']
                    .includes(e.code)) {
                    continue
                }
                throw e
            }
            const later = apply(records, plan, content)
            expect({seed, step, clashes: findClashes(later.records.values())}).toEqual({seed, step, clashes: []})
            if (later.deltas.length === 0) {
                continue
            }
            changes++
            const undo = planUndo({kind: 'undo', change: CHANGE},
                inputOf([...later.records.values()]), later.deltas)
            const back = apply(later.records, undo, content)
            expect({seed, step, set: liveSet(back.records), skipped: undo.skipped})
                .toEqual({seed, step, set: liveSet(records), skipped: []})
            const undone: Change = {...undo.meta, id: 'c'.repeat(40), at: new Date(0), machineName: 'studio', parents: []}
            const redo = planRedo({kind: 'redo', change: CHANGE},
                inputOf([...back.records.values()]), {change: undone, deltas: back.deltas})
            const forward = apply(back.records, redo, content)
            expect({seed, step, set: liveSet(forward.records), skipped: redo.skipped})
                .toEqual({seed, step, set: liveSet(later.records), skipped: []})
            records = forward.records
        }
    }
    expect(changes).toBeGreaterThan(2000)
})
