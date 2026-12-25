/**
 * Random folders, owner changes and journal changes, with the projector killed at random file operations.
 * PROJECTOR_SEEDS=<first>:<count> runs other seeds than the usual ones.
 */
import fs from "node:fs"
import path from "node:path"
import {FileCloner} from "@/manager/file-cloner"
import {listFolder, locate, scanFolder} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {findClashes, isUnder, rebase} from "@/manager/paths"
import {Projection} from "@/manager/projector"
import {SampleId, SampleRecord} from "@/manager/types"
import {createSampleFolder, hashOf, record, SampleFolder} from "./sample-folder"

/** Counts file operations while armed. Once the last one is reached, every later one fails, as after a kill. */
const mockKill = {
    armed: false, left: 0, afterwards: false, dead: false,
    async gate<R>(work: () => Promise<R>): Promise<R> {
        if (!mockKill.armed) {
            return work()
        }
        if (mockKill.dead) {
            throw new Error('killed')
        }
        if (--mockKill.left > 0) {
            return work()
        }
        mockKill.dead = true
        if (mockKill.afterwards) {
            await work()
        }
        throw new Error('killed')
    },
}

jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
    const gated = <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
        (...args: A): Promise<R> => mockKill.gate(() => work(...args))
    return {
        ...actual,
        chmod: gated(actual.chmod), link: gated(actual.link), mkdir: gated(actual.mkdir),
        rename: gated(actual.rename), rm: gated(actual.rm), rmdir: gated(actual.rmdir), unlink: gated(actual.unlink),
        // Flushing takes most of the time and shows nothing here, since no power is cut.
        open: async (file: string, flags?: string) => {
            const opened: import('node:fs/promises').FileHandle[] = []
            try {
                return await mockKill.gate(async () => {
                    const handle = await actual.open(file, flags)
                    opened.push(handle)
                    handle.sync = async () => undefined
                    return handle
                })
            } catch (e) {
                await opened[0]?.close()
                throw e
            }
        },
    }
})

const MADE_AT = new Date('2026-01-01T00:00:00Z')

/** Copies without starting programs. All copies get one time, so that edits can keep it. */
const cloner: FileCloner = {
    sharesBlocks: false,
    clone: async pairs => {
        for (const {from, to} of pairs) {
            await mockKill.gate(async () => {
                fs.mkdirSync(path.dirname(to), {recursive: true})
                fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
                fs.chmodSync(to, 0o644)
                fs.utimesSync(to, MADE_AT, MADE_AT)
            })
        }
    },
}

interface Random {
    /** A whole number from 0 up to the limit, without it. */
    below(limit: number): number
    chance(probability: number): boolean
    pick<T>(items: readonly T[]): T
}

function createRandom(seed: number): Random {
    let value = seed
    const next = (): number => {
        value = (value + 0x6D2B79F5) | 0
        let mixed = Math.imul(value ^ (value >>> 15), 1 | value)
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
    }
    const below = (limit: number): number => Math.floor(next() * limit)
    return {below, chance: probability => next() < probability, pick: items => items[below(items.length)]}
}

const FOLDERS = ['', '', 'A', 'a', 'A/B', 'C', 'C/D']
const NAMES = ['k.wav', 'K.wav', 'l.wav', 'm', 'B']
const POOL = ['c-one', 'c-two', 'c-six', 'longer one']

class Lost extends Error {
}

/** One library through several rounds of changes. */
async function live(seed: number, lab: SampleFolder): Promise<void> {
    const random = createRandom(seed)
    const records = new Map<SampleId, SampleRecord>()
    const contentOf = new Map(POOL.map(content => [hashOf(content), content]))
    /** What the owner made and has not removed. */
    const precious = new Set<string>()
    /** What the owner ever wrote to the folder, copies of known content too. */
    const ownMade = new Set<string>()
    /** Edits made when it was certain which sample's file it was. */
    const editOf = new Map<string, SampleId>()
    /** Files that are certainly new and nobody's edit, which must stay where the owner put them. */
    const newAt = new Map<string, string>()
    /** Paths where the owner removed a file since the state was saved: a new one there may count as an edit. */
    const cleared = new Set<string>()
    let state: FolderState = {applied: null, entries: new Map()}
    let head = 0
    let made = 0
    let recorded = new Set<string>()

    const randomPath = (): string => path.posix.join(random.pick(FOLDERS), random.pick(NAMES))
    const files = (): string[] => fs.readdirSync(lab.folder, {recursive: true, encoding: 'utf8'})
        .filter(name => fs.lstatSync(path.join(lab.folder, name)).isFile()).sort()

    /** Changes the journal, unless that would make paths clash. */
    function journal(...changed: SampleRecord[]): void {
        const next = new Map(records)
        changed.forEach(item => next.set(item.id, item))
        if (findClashes(next.values()).length === 0) {
            changed.forEach(item => records.set(item.id, item))
        }
    }

    async function changeJournal(): Promise<void> {
        const all = [...records.values()]
        const alive = all.filter(item => !item.deleted)
        const kind = random.below(9)
        if (kind <= 1 || alive.length === 0) {
            journal(record(++made, randomPath(), random.pick(POOL)))
            return
        }
        const one = random.pick(alive)
        const other = random.pick(alive)
        if (kind === 2) {
            journal({...one, path: randomPath()})
        } else if (kind === 3) {
            journal({...one, path: other.path}, {...other, path: one.path})
        } else if (kind === 4) {
            journal({...one, deleted: true})
        } else if (kind === 5) {
            const back = random.pick(all)
            journal({...back, deleted: false, path: random.chance(0.5) ? back.path : randomPath()})
        } else if (kind === 6) {
            journal({...one, content: record(0, 'x', random.pick(POOL)).content})
        } else if (kind === 7) {
            const from = random.pick(FOLDERS.filter(name => name !== ''))
            const to = random.pick(FOLDERS.filter(name => name !== ''))
            journal(...alive.filter(item => isUnder(item.path, from)).map(item => ({...item, path: rebase(item.path, from, to)})))
        } else {
            await recordAnEdit(alive)
        }
    }

    /** Stores an edit and either makes it the sample's content or a sample beside it. */
    async function recordAnEdit(alive: readonly SampleRecord[]): Promise<void> {
        const {edited} = await scanFolder(lab.folder, state, {rehashAll: true})
        const located = locate((await listFolder(lab.folder)).files, state.entries.keys())
        for (const {path: name, base} of edited) {
            const file = located.get(name)
            const sample = alive.find(item => item.id === base.id)
            if (!file || !sample) {
                continue
            }
            const content = lab.read(file.name)
            await lab.ingest(content)
            contentOf.set(hashOf(content), content)
            recorded.add(hashOf(content))
            editOf.delete(content)
            newAt.delete(content)
            const edit = record(++made, `edited ${made}.wav`, content)
            journal(random.chance(0.5) ? {...sample, content: edit.content} : edit)
        }
    }

    function removeByOwner(name: string): void {
        precious.delete(lab.read(name))
        cleared.add(name.toLowerCase())
        // A file differing only by letter case now stands for the removed one.
        newAt.forEach((other, content) => other.toLowerCase() === name.toLowerCase() && newAt.delete(content))
        fs.rmSync(path.join(lab.folder, name))
    }

    /** What the owner does with other programs. `settled` if no projection is unfinished. */
    async function changeFolder(settled: boolean): Promise<void> {
        const present = files()
        const kind = random.below(6)
        if (kind <= 1 && present.length > 0) {
            const name = random.pick(present)
            const secret = random.chance(0.5)
            const old = lab.read(name)
            const content = secret ? `${++made}`.padStart(old.length, 'e') : `edit ${++made} of seed ${seed}`
            if (settled) {
                const located = locate((await listFolder(lab.folder)).files, state.entries.keys())
                const tracked = [...located].find(([, file]) => file.name === name)
                const id = tracked && state.entries.get(tracked[0])?.id
                if (id !== undefined) {
                    editOf.set(content, id)
                }
            }
            precious.delete(old)
            precious.add(content)
            ownMade.add(content)
            if (secret) {
                lab.editSecretly(name, content)
            } else {
                lab.write(name, content)
            }
        } else if (kind === 2 && present.length > 0) {
            removeByOwner(random.pick(present))
        } else if (kind >= 3) {
            const name = randomPath()
            const target = path.join(lab.folder, name)
            const parents = name.split('/').slice(0, -1).map((_, index, all) => all.slice(0, index + 1).join('/'))
            if (!fs.existsSync(target) && parents.every(dir => !lab.has(dir) || fs.statSync(path.join(lab.folder, dir)).isDirectory())) {
                const content = random.chance(0.2) ? random.pick(POOL) : `new ${++made} of seed ${seed}`
                if (!POOL.includes(content)) {
                    precious.add(content)
                    if (!cleared.has(name.toLowerCase())) {
                        newAt.set(content, name)
                    }
                }
                ownMade.add(content)
                lab.write(name, content)
            }
        }
    }

    const headName = (): string => `${head}`.padStart(40, '0')
    const project = (): Promise<Projection> => lab.project(headName(), [...records.values()], state, {recorded})

    /** True if it was killed before it was done. */
    async function projectAndKill(): Promise<boolean> {
        Object.assign(mockKill, {armed: true, dead: false, left: 1 + random.below(40), afterwards: random.chance(0.5)})
        try {
            await project()
        } catch (e) {
            if (!mockKill.dead) {
                throw e
            }
        } finally {
            mockKill.armed = false
        }
        return mockKill.dead
    }

    function checkNothingLost(): void {
        const kept = new Set([...Object.values(lab.contents()), ...lab.asideFiles().map(file => fs.readFileSync(file, 'utf8')),
            ...contentOf.values()])
        for (const content of precious) {
            if (!kept.has(content)) {
                throw new Lost(`Lost ${content}`)
            }
        }
    }

    async function check(result: Projection): Promise<void> {
        checkNothingLost()
        expect(lab.asideFiles()).toEqual([])
        const {entries} = result.state
        const ids = [...entries.values()].map(entry => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        const located = locate((await listFolder(lab.folder)).files, entries.keys())
        expect(located.size).toBe(entries.size)
        const kept = new Set(result.kept)
        for (const item of records.values()) {
            const file = located.get(item.path)
            const entry = entries.get(item.path)
            if (item.deleted || kept.has(item.path)) {
                continue
            }
            // Whatever the journal wants is there, or an edit of it that belongs to the sample.
            expect({path: item.path, id: entry?.id}).toEqual({path: item.path, id: item.id})
            const content = file && lab.read(file.name)
            if (content !== contentOf.get(item.content.hash)) {
                expect({content, isEdit: ownMade.has(content ?? ''), base: entry?.hash})
                    .toEqual({content, isEdit: true, base: item.content.hash})
            }
        }
        for (const [content, name] of newAt) {
            if (precious.has(content)) {
                expect({name, content: lab.has(name) && lab.read(name)}).toEqual({name, content})
            }
        }
        for (const [name, file] of located) {
            const id = editOf.get(lab.read(file.name))
            if (id !== undefined) {
                expect({name, id: entries.get(name)?.id}).toEqual({name, id})
            }
        }
    }

    await lab.ingest(...POOL)
    for (let count = 0; count < 5; count++) {
        journal(record(++made, randomPath(), random.pick(POOL)))
    }
    for (let round = 0; round < 5; round++) {
        recorded = new Set()
        for (let count = random.below(4); count > 0; count--) {
            await changeFolder(true)
        }
        for (let count = random.below(5); count > 0; count--) {
            await changeJournal()
        }
        head++
        for (let count = random.below(4); count > 0; count--) {
            const killed = await projectAndKill()
            checkNothingLost()
            if (random.chance(0.3)) {
                await changeFolder(false)
            }
            if (!killed && random.chance(0.5)) {
                break
            }
            if (random.chance(0.15)) {
                await changeJournal()
                head++
            }
        }
        const result = await project()
        await check(result)
        const before = lab.contents()
        state = result.state
        const again = await project()
        expect(lab.contents()).toEqual(before)
        expect({written: again.written, removed: again.removed}).toEqual({written: 0, removed: 0})
        expect(new Map([...again.state.entries].sort())).toEqual(new Map([...state.entries].sort()))
        state = again.state
        cleared.clear()
    }
}

const [first, count] = (process.env.PROJECTOR_SEEDS ?? '1:150').split(':').map(Number)

test(`nothing is lost or misplaced, whatever happens (${count} seeds from ${first})`, async () => {
    for (let seed = first; seed < first + count; seed++) {
        const lab = createSampleFolder(cloner)
        try {
            await live(seed, lab)
        } catch (e) {
            throw new Error(`Seed ${seed} (PROJECTOR_SEEDS=${seed}:1): ${e instanceof Error ? e.stack : String(e)}`)
        } finally {
            lab.remove()
        }
    }
}, 60000 + count * 1000)
