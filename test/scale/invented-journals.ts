/** Journals of invented samples without any audio, for the measurement of merging. */
import {createHash} from "node:crypto"
import path from "node:path"
import {FolderMove} from "@/manager/holding/follow"
import {signature} from "@/manager/import-stream"
import {commitMessage} from "@/manager/journal/change-meta"
import {createJournal, GitJournal, openJournal} from "@/manager/journal/git-journal"
import {mergeHistory} from "@/manager/merge/history-merger"
import {settleChange} from "@/manager/merge/settle"
import {ShownDelta} from "@/manager/merge/types"
import {CommandRunner} from "@/manager/process"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeId, ChangeKind, ChangeMeta, Content, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {invent} from "./invented"

/** A machine with its journal. */
export interface Station {
    readonly name: string
    /** The ID of the machine. */
    readonly id: string
    readonly dir: string
    readonly journal: GitJournal
}

function digits(text: string): string {
    return createHash('sha256').update(text).digest('hex')
}

/** An ID that depends only on the text. */
function idOf(text: string): SampleId {
    const found = digits(text)
    return [found.slice(0, 8), found.slice(8, 12), `4${found.slice(13, 16)}`, `8${found.slice(17, 20)}`, found.slice(20, 32)]
        .join('-')
}

/** A content that no other text gives. Nothing has it: these journals come without audio. */
export function contentOf(text: string): Content {
    return {hash: digits(`content ${text}`), size: 4096}
}

export function recordOf(path: LibraryPath, content: string): SampleRecord {
    return {id: idOf(path), path, content: contentOf(content), deleted: false}
}

/** The samples of an invented library. */
export function inventRecords(seed: number, count: number): SampleRecord[] {
    return [...invent(seed, count)].map(([path, content]) => recordOf(path, `${seed}:${content}`))
}

export function meta(station: Station, kind: ChangeKind, summary: string): ChangeMeta {
    return {version: 1, kind, machine: station.id, summary, ...kind === 'merge' ? {from: 'another'} : {}}
}

async function stationAt(runner: CommandRunner, dir: string, name: string, isNew: boolean): Promise<Station> {
    const id = idOf(`machine ${name}`)
    const make = isNew ? createJournal : openJournal
    return {name, id, dir, journal: await make(runner, dir, {id, name}, () => new Date())}
}

/** A journal with these samples, added in one change. */
export async function startStation(runner: CommandRunner, dir: string,
    records: readonly SampleRecord[]): Promise<Station> {
    const station = await stationAt(runner, dir, 'start', true)
    await station.journal.commit(await station.journal.head(), meta(station, 'add', 'Add samples'),
        {records, conflicts: new Map()})
    return station
}

/** A machine whose journal, in this folder, is a copy of another's. */
export async function copyStation(runner: CommandRunner, from: string, dir: string): Promise<Station> {
    const name = path.basename(dir)
    await runner.run('cp', ['-R', from, dir])
    return stationAt(runner, dir, name, false)
}

/** Records an ordinary change as the library does, given the samples as they are to be, and for a move what it moves. */
export async function change(station: Station, kind: ChangeKind,
    wanted: readonly SampleRecord[], moved?: FolderMove): Promise<ShownDelta & {id: ChangeId}> {
    const {journal} = station
    const head = await journal.head()
    const settled = settleChange({records: await journal.records(head), conflicts: await journal.conflicts(head)}, wanted)
    const said = {...meta(station, kind, `${kind} ${wanted.length} samples`), ...moved === undefined ? {} : {moved}}
    return {...settled, id: await journal.commit(head, said, settled)}
}

export interface OneWay {
    /** How many samples both machines edit first, which stay in conflict. */
    readonly conflicts: number
    /** How many times one machine then takes in a change of the other, which never takes anything back. */
    readonly merges: number
}

/**
 * Gives `ours` a history of many merges with `theirs`. The merges of single new samples are written straight into the
 * journal, since they are only there to be received: working out each would take as long as a real one.
 */
export async function mergeOneWay(runner: CommandRunner, ours: Station, theirs: Station, records: readonly SampleRecord[],
    {conflicts, merges}: OneWay): Promise<ChangeId> {
    for (const station of [ours, theirs]) {
        await change(station, 'edit', records.slice(0, conflicts)
            .map(record => ({...record, content: contentOf(`${station.name} ${record.id}`)})))
    }
    const from = await ours.journal.receive({kind: 'folder', folder: theirs.dir}, theirs.id)
    const {head} = await mergeHistory(ours.journal, from, meta(ours, 'merge', 'Merge'))

    const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`
    const commit = (ref: string, mark: number, station: Station, kind: ChangeKind, parents: string,
        record: SampleRecord): string =>
        `commit ${ref}\nmark :${mark}\ncommitter ${signature({id: station.id, name: station.name}, new Date())}\n`
        + `${data(commitMessage(meta(station, kind, kind)))}${parents}`
        + `M 100644 inline ${journalFile(record.id)}\n${data(serializeRecord(record))}`
    function* stream(): Generator<string> {
        for (let n = 1; n <= merges; n++) {
            const record = recordOf(`One way/${n}.wav`, `one way ${n}`)
            yield commit('refs/build/theirs', 2 * n, theirs, 'add', `from ${n === 1 ? from : `:${2 * n - 2}`}\n`, record)
            yield commit('refs/heads/main', 2 * n + 1, ours, 'merge',
                `from ${n === 1 ? head : `:${2 * n - 1}`}\nmerge :${2 * n}\n`, record)
        }
        yield 'done\n'
    }
    const git = [`--git-dir=${ours.dir}`]
    await runner.run('git', [...git, 'fast-import', '--quiet', '--done'], {input: stream()})
    await runner.run('git', [...git, 'update-ref', '-d', 'refs/build/theirs'])
    return ours.journal.head()
}
