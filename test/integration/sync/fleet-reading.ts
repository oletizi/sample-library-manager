/**
 * What machines have, read by git and from the disk, without the code that is tested. The only thing taken over from the program is
 * where it keeps what.
 */
import {createHash} from "node:crypto"
import {execFileSync, spawnSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {ChangeId, ContentHash, LibraryPath, SampleId} from "@/manager/types"
import {filesIn, LibraryLab} from "../manager/library-lab"
import {journalOf} from "../manager/twin-lab"

export const MAIN = 'refs/heads/main'
const HASH = /^[0-9a-f]{64}$/

export function git(lab: Pick<LibraryLab, 'data'>, args: readonly string[], input?: string): Buffer {
    return execFileSync('git', [`--git-dir=${path.join(lab.data, 'journal')}`, ...args], {input, maxBuffer: 2 ** 28, stdio: ['pipe', 'pipe', 'pipe']})
}

export const lines = (out: Buffer): string[] => out.toString().split('\n').filter(line => line !== '')

/** The texts of blobs, in the order of their IDs. */
export function blobs(lab: LibraryLab, ids: readonly string[]): string[] {
    if (ids.length === 0) {
        return []
    }
    const out = git(lab, ['cat-file', '--batch'], ids.map(id => `${id}\n`).join(''))
    const texts: string[] = []
    for (let at = 0; at < out.length;) {
        const end = out.indexOf('\n', at)
        const size = Number(out.subarray(at, end).toString().split(' ')[2])
        texts.push(out.subarray(end + 1, end + 1 + size).toString())
        at = end + 2 + size
    }
    return texts
}

/** Every ref with what it leads to. */
export function refs(lab: LibraryLab): ReadonlyMap<string, ChangeId> {
    return new Map(lines(git(lab, ['for-each-ref', '--format=%(refname) %(objectname)'])).map((line): [string, string] => {
        const [name, id] = line.split(' ')
        return [name, id]
    }))
}

/** Asked for so often that starting git each time took a tenth of a session. Git has a ref in a file of its own, or else among the packed ones. */
export function headOf(lab: LibraryLab): ChangeId {
    const file = path.join(lab.data, 'journal', MAIN)
    const head = fs.existsSync(file) ? /^([0-9a-f]{40})\n$/.exec(fs.readFileSync(file, 'utf8'))?.[1] : refs(lab).get(MAIN)
    if (head === undefined) {
        throw new Error(`The journal of ${lab.root} has no head`)
    }
    return head
}

/** Everything that the library shows, records and conflicts alike, under one name. */
export const treeOf = (lab: LibraryLab): string => git(lab, ['rev-parse', `${MAIN}^{tree}`]).toString().trim()

/** Whether a change is in the journal and is, or comes before, another one. */
export function contains(lab: LibraryLab, change: ChangeId, earlier: ChangeId): boolean {
    return spawnSync('git', [`--git-dir=${journalOf(lab)}`, 'merge-base', '--is-ancestor', earlier, change]).status === 0
}

/** Everything that was done in the library, apart from merges, of which each machine can have its own. */
export const changesIn = (lab: LibraryLab): readonly ChangeId[] => lines(git(lab, ['rev-list', '--no-merges', MAIN])).sort()

export interface ShownSample {
    readonly id: SampleId
    readonly path: LibraryPath
    readonly hash: ContentHash
}

/** History never changes, so what is known of a change stays true. */
const [liveAt, versionsAt] = [new Map<ChangeId, readonly ShownSample[]>(), new Map<ChangeId, ReadonlySet<ContentHash>>()]

/** The live samples as of a change. */
export function samples(lab: LibraryLab, at: ChangeId = headOf(lab)): readonly ShownSample[] {
    const known = liveAt.get(at)
    if (known) {
        return known
    }
    const entries = lines(git(lab, ['ls-tree', '-r', at, 'records'])).map(line => line.split(/[ \t]/))
    const texts = blobs(lab, entries.map(([, , oid]) => oid))
    const found = entries.flatMap(([, , , file], index): ShownSample[] => {
        const [, name, hash, state] = /\npath ([^\n]+)\n+content ([0-9a-f]{64}) \d+\n+state (live|deleted)\n$/.exec(texts[index]) ?? []
        if (state === undefined) {
            throw new Error(`Not a record: ${file}: ${texts[index]}`)
        }
        return state === 'live' ? [{id: path.posix.basename(file), path: name, hash}] : []
    })
    liveAt.set(at, found)
    return found
}

/** Every content that anything in the history up to a change names: replaced, deleted and competing ones too. */
export function versions(lab: LibraryLab, at: ChangeId = headOf(lab)): ReadonlySet<ContentHash> {
    const known = versionsAt.get(at)
    if (known) {
        return known
    }
    const objects = lines(git(lab, ['rev-list', '--full-history', '--objects', at, '--', 'records', 'conflicts']))
        .map(line => line.split(' ')).filter(([, file = '']) => /^(records|conflicts)\/..\/..\/./.test(file)).map(([oid]) => oid)
    const found = new Set(blobs(lab, objects)
        .flatMap(text => [...text.matchAll(/^content (?:[0-9a-f]{40} |- )?([0-9a-f]{64}) \d+$/gm)].map(([, hash]) => hash)))
    versionsAt.set(at, found)
    return found
}

/**
 * Every text that was ever written below here, with the file that got it. The IDs of the objects alone would not do: a text that two
 * samples have is one object, which git lists with one of the files only.
 */
function writtenBelow(lab: LibraryLab, at: ChangeId, place: string): readonly {readonly oid: string; readonly file: string}[] {
    const found = new Map(lines(git(lab, ['log', '--full-history', '--raw', '--root', '-m', '--no-renames', '--no-abbrev', '--format=', at, '--', place]))
        .map(line => line.split(/[ \t]/)).filter(([, , , , action]) => action !== 'D')
        .map(([, , , oid, , file]) => [`${oid} ${file}`, {oid, file}]))
    return [...found.values()]
}

/** Every content that one sample ever had. */
export function versionsOf(lab: LibraryLab, id: SampleId): ReadonlySet<ContentHash> {
    const written = writtenBelow(lab, headOf(lab), `records/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`)
    return new Set(blobs(lab, written.map(({oid}) => oid)).flatMap(text => /\ncontent ([0-9a-f]{64}) /.exec(text)?.[1] ?? []))
}

/** What the history up to a change has of one sample. */
export interface SampleHistory {
    /** Where its record has it, live or deleted; null if it has none any more. */
    readonly now: LibraryPath | null
    readonly paths: ReadonlySet<LibraryPath>
    readonly contents: ReadonlySet<ContentHash>
}

/** Everything that any sample ever was, by its ID. */
export function sampleHistories(lab: LibraryLab, at: ChangeId): ReadonlyMap<SampleId, SampleHistory> {
    const named = writtenBelow(lab, at, 'records')
    const texts = blobs(lab, named.map(({oid}) => oid))
    const present = new Map(lines(git(lab, ['ls-tree', '-r', at, 'records'])).map(line => line.split(/[ \t]/)).map(([, , oid, file]) => [file, oid]))
    const found = new Map<SampleId, {now: LibraryPath | null; paths: Set<LibraryPath>; contents: Set<ContentHash>}>()
    named.forEach(({oid, file}, index) => {
        const [, name, hash] = /\npath ([^\n]+)\n+content ([0-9a-f]{64}) /.exec(texts[index]) ?? []
        if (hash === undefined) {
            throw new Error(`Not a record: ${file}: ${texts[index]}`)
        }
        const id = path.posix.basename(file)
        const sample = found.get(id) ?? {now: null, paths: new Set(), contents: new Set()}
        found.set(id, sample)
        sample.paths.add(name)
        sample.contents.add(hash)
        sample.now = present.get(file) === oid ? name : sample.now
    })
    return found
}

export interface Stored {
    readonly size: number
    /** Whether the file has the content that its name tells. */
    readonly isSound: boolean
}

export function storedFile({data}: Pick<LibraryLab, 'data'>, hash: ContentHash): string {
    return path.join(data, 'store', hash.slice(0, 2), hash)
}

/** All audio in the store, each file read and hashed. */
export function stored(lab: Pick<LibraryLab, 'data'>): ReadonlyMap<ContentHash, Stored> {
    const store = path.join(lab.data, 'store')
    const names = fs.existsSync(store) ? fs.readdirSync(store, {recursive: true, encoding: 'utf8'}) : []
    return new Map(names.map(name => path.basename(name)).filter(name => HASH.test(name)).map((hash): [string, Stored] => {
        const content = fs.readFileSync(storedFile(lab, hash))
        return [hash, {size: content.length, isSound: createHash('sha256').update(content).digest('hex') === hash}]
    }))
}

/** What this machine has written down of the audio that an archive has told it to hold. */
export function claimed({data}: Pick<LibraryLab, 'data'>, archive: string): ReadonlySet<ContentHash> {
    const file = path.join(data, 'archived', archive)
    return new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(line => line !== '') : [])
}

/** The same of every archive that it has a list of, also of one that is no more. */
export function claimedByAny(lab: Pick<LibraryLab, 'data'>): ReadonlySet<ContentHash> {
    return new Set(filesBelow(lab, 'archived').flatMap(archive => [...claimed(lab, archive)]))
}

/** The stored audio that this machine has written down as damaged. */
export function noted({data}: Pick<LibraryLab, 'data'>): ReadonlySet<ContentHash> {
    const file = path.join(data, 'damaged-audio')
    return new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(line => line !== '') : [])
}

/** Every file below a folder of the library data, by its path in that. */
export function filesBelow({data}: Pick<LibraryLab, 'data'>, name: string): readonly string[] {
    const dir = path.join(data, name)
    return fs.existsSync(dir) ? Object.keys(filesIn(dir)) : []
}

/** Whether some process holds a lock on the file. The file itself always stays. */
export function isLocked(file: string): boolean {
    if (!fs.existsSync(file)) {
        return false
    }
    const [command, args] = process.platform === 'darwin' ? ['/usr/bin/lockf', ['-k', '-s', '-t', '0']] : ['flock', ['-n']]
    return spawnSync(command, [...args, file, 'true']).status !== 0
}
