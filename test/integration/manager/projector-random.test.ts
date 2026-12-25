/**
 * Random folders, owner changes and journal changes, with the projector killed at random file operations.
 * PROJECTOR_SEEDS=<first>:<count> runs other seeds than the usual ones.
 */
import fs from "node:fs"
import path from "node:path"
import {DiskFile, listFolder, locate, scanFolder} from "@/manager/folder-scanner"
import {FolderState} from "@/manager/folder-state"
import {findClashes, isUnder, pathKey, rebase} from "@/manager/paths"
import {Projection} from "@/manager/projector"
import {LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {killableCloner, OperationKind, runAndKill} from "./kill-switch"
import {isRoot} from "./locks"
import {createRandom} from "./random"
import {createSampleFolder, hashOf, record, SampleFolder} from "./sample-folder"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FOLDERS = ['', '', 'A', 'a', 'A/B', 'C', 'C/D']
const NAMES = ['k.wav', 'K.wav', 'l.wav', 'm', 'B']
const POOL = ['c-one', 'c-two', 'c-six', 'longer one']

/** The first renames write the manifest and take files out; links and unlinks return and remove them. */
const EARLY: readonly (readonly OperationKind[])[] = [['rename'], ['link'], ['unlink'], ['link', 'unlink']]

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
    /** What the owner wrote at each path. A case-sensitive disk can hold several files with one key. */
    const ownAt = new Set<string>()
    const asOwn = (name: string, content: string): string => JSON.stringify([pathKey(name), content])
    /** Contents whose stored copy is damaged. */
    const damaged = new Set<string>()
    /** Edits made when it was certain which sample's file it was. */
    const editOf = new Map<string, SampleId>()
    /** Files that are certainly new and nobody's edit, which must stay where the owner put them. */
    const newAt = new Map<string, string>()
    /** Paths where the owner removed a file since the state was saved: a new one there may count as an edit. */
    const cleared = new Set<string>()
    let state: FolderState = {applied: null, entries: new Map()}
    let head = 0
    let made = 0
    /** Paths on disk of files whose edits were recorded in this round, with what was recorded from them. */
    let recorded = new Map<LibraryPath, string>()
    /** Files over which the owner wrote one content, and where that is not recorded: their inodes, with the content. */
    const alike = new Map<number, string>()

    const randomPath = (): string => path.posix.join(random.pick(FOLDERS), random.pick(NAMES))
    const files = (): string[] => fs.readdirSync(lab.folder, {recursive: true, encoding: 'utf8'})
        .filter(name => fs.lstatSync(path.join(lab.folder, name)).isFile()).sort()

    const isFile = (name: string): boolean => lab.has(name) && fs.statSync(path.join(lab.folder, name)).isFile()
    const inode = (name: string): number => fs.statSync(path.join(lab.folder, name)).ino

    /** Changes the journal, unless that would make paths clash. */
    function journal(...changed: SampleRecord[]): boolean {
        const next = new Map(records)
        changed.forEach(item => next.set(item.id, item))
        if (findClashes(next.values()).length > 0) {
            return false
        }
        changed.forEach(item => records.set(item.id, item))
        return true
    }

    /** `settled` if no projection is unfinished, without which nothing is ever recorded. */
    async function changeJournal(settled: boolean): Promise<void> {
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
        } else if (settled) {
            await recordEdits()
        }
    }

    /** Stores some of the edits and makes each either its sample's content or a sample beside it. */
    async function recordEdits(): Promise<void> {
        const {edited} = await scanFolder(lab.folder, state)
        const located = locate((await listFolder(lab.folder)).files, state.entries.keys())
        for (const {path: name, base} of edited) {
            const file = located.get(name)
            const sample = records.get(base.id)
            if (!file || !sample || sample.deleted || recorded.has(file.path) || random.chance(0.4)) {
                continue
            }
            const content = lab.read(file.name)
            const edit = record(++made, `edited ${made}.wav`, content)
            if (journal(random.chance(0.5) ? {...sample, content: edit.content} : edit)) {
                await lab.ingest(content)
                contentOf.set(hashOf(content), content)
                recorded.set(file.path, hashOf(content))
                alike.delete(inode(file.name))
                editOf.delete(content)
                newAt.delete(content)
            }
        }
    }

    /** Another program writes the same content over several samples. */
    async function editAlike(): Promise<void> {
        const content = `alike ${++made} of seed ${seed}`
        const located = locate((await listFolder(lab.folder)).files, state.entries.keys())
        for (const {name} of located.values()) {
            if (random.chance(0.6)) {
                await editFile(name, true, content)
                alike.set(inode(name), content)
            }
        }
        editOf.delete(content)
    }

    /** Every unrecorded one of several identical edits is still in the very file it was made in. */
    function checkAlike(): void {
        const found = new Map(files().map(name => [inode(name), lab.read(name)]))
        for (const [file, content] of alike) {
            expect({file, content: found.get(file)}).toEqual({file, content})
        }
    }

    /** The owner destroys what a file holds. */
    function giveUp(name: string): void {
        precious.delete(lab.read(name))
        alike.delete(inode(name))
    }

    function removeByOwner(name: string): void {
        giveUp(name)
        cleared.add(name.toLowerCase())
        // A file differing only by letter case now stands for the removed one.
        newAt.forEach((other, content) => other.toLowerCase() === name.toLowerCase() && newAt.delete(content))
        fs.rmSync(path.join(lab.folder, name))
    }

    /** What the owner does with other programs. `settled` if no projection is unfinished. */
    async function changeFolder(settled: boolean): Promise<void> {
        const present = files()
        const kind = random.below(7)
        if (kind === 6) {
            if (settled) {
                await editAlike()
            }
        } else if (kind <= 1 && present.length > 0) {
            await editFile(random.pick(present), settled)
        } else if (kind === 2 && present.length > 0) {
            removeByOwner(random.pick(present))
        } else if (kind >= 3) {
            const name = randomPath()
            writeNew(name, random.chance(0.2) ? random.pick(POOL) : null)
        }
    }

    async function editFile(name: string, settled: boolean, given?: string): Promise<void> {
        const secret = given === undefined && random.chance(0.5)
        const old = lab.read(name)
        const content = given ?? (secret ? `${++made}`.padStart(old.length, 'e') : `edit ${++made} of seed ${seed}`)
        if (settled) {
            const located = locate((await listFolder(lab.folder)).files, state.entries.keys())
            const tracked = [...located].find(([, file]) => file.name === name)
            const id = tracked && state.entries.get(tracked[0])?.id
            if (id !== undefined) {
                editOf.set(content, id)
            }
        }
        giveUp(name)
        precious.add(content)
        ownMade.add(content)
        ownAt.add(asOwn(name, content))
        if (secret) {
            lab.editSecretly(name, content)
        } else {
            lab.write(name, content)
        }
    }

    /** Writes a new file, with content of its own unless some is given, if its path is free. */
    function writeNew(name: string, copied: string | null): void {
        const target = path.join(lab.folder, name)
        const parents = name.split('/').slice(0, -1).map((_, index, all) => all.slice(0, index + 1).join('/'))
        if (!fs.existsSync(target) && parents.every(dir => !lab.has(dir) || fs.statSync(path.join(lab.folder, dir)).isDirectory())) {
            const content = copied ?? `new ${++made} of seed ${seed}`
            if (copied === null) {
                precious.add(content)
                // Of two names that differ by letter case, either may stand for the sample.
                if (!cleared.has(name.toLowerCase()) && !files().some(other => pathKey(other) === pathKey(name))) {
                    newAt.set(content, name)
                }
            }
            ownMade.add(content)
            ownAt.add(asOwn(name, content))
            lab.write(name, content)
        }
    }

    /** Paths of the state whose sample the journal has elsewhere, with other content or not at all. */
    function changedPaths(): LibraryPath[] {
        return [...state.entries].filter(([name, {id, hash}]) => {
            const item = records.get(id)
            return !item || item.deleted || item.path !== name || item.content.hash !== hash
        }).map(([name]) => name)
    }

    /** Edits a file that the projection was about to take, or writes a new one where it took one. */
    async function strike(aim: LibraryPath | undefined): Promise<void> {
        const paths = changedPaths()
        if (paths.length === 0) {
            return
        }
        const name = aim !== undefined && random.chance(0.7) ? aim : random.pick(paths)
        if (isFile(name)) {
            await editFile(name, false)
        } else {
            writeNew(name, null)
        }
    }

    /** Has the journal change one sample that is in the folder; returns its path there. */
    function changeOne(): LibraryPath | undefined {
        const present = [...state.entries].filter(([name, {id}]) => isFile(name) && records.get(id)?.deleted === false)
        if (present.length === 0) {
            return undefined
        }
        const [name, {id}] = random.pick(present)
        const item = records.get(id)
        if (item) {
            journal(random.chance(0.7) ? {...item, path: `moved ${++made}.wav`}
                : random.chance(0.5) ? {...item, deleted: true}
                    : {...item, content: record(0, 'x', random.pick(POOL)).content})
        }
        return name
    }

    /** Killed early, then the owner is quick, and killed early again. `settled` as for changeFolder. */
    async function killEarly(settled: boolean): Promise<void> {
        const aim = changeOne()
        const before = random.below(3)
        if (before === 0) {
            copyAhead()
        } else if (before === 1 && aim !== undefined && isFile(aim)) {
            await editFile(aim, settled)
        }
        for (let count = 1 + random.below(3), first = true; count > 0; count--, first = false) {
            if (first && before === 0) {
                // About when the plan is written and the first file is taken.
                await projectAndKill(1 + random.below(3), 'rename')
            } else {
                await projectAndKill(1 + random.below(4), ...random.pick(EARLY))
            }
            checkNothingLost()
            await strike(aim)
        }
    }

    /** Puts a copy of a sample where the journal is about to move it. */
    function copyAhead(): void {
        for (const [name, {id, hash}] of state.entries) {
            const item = records.get(id)
            const content = contentOf.get(hash)
            if (item && !item.deleted && item.path !== name && content !== undefined && random.chance(0.8)) {
                writeNew(item.path, content)
            }
        }
    }

    const headName = (): string => `${head}`.padStart(40, '0')
    const project = (): Promise<Projection> => lab.project(headName(), [...records.values()], state, {recorded})

    /** True if it was killed before it was done. */
    const projectAndKill = (left = 1 + random.below(40), ...only: OperationKind[]): Promise<boolean> =>
        runAndKill({left, only, afterwards: random.chance(0.5)}, project)

    function checkNothingLost(): void {
        const kept = new Set([...Object.values(lab.contents()), ...lab.asideFiles().map(file => fs.readFileSync(file, 'utf8')),
            ...contentOf.values()])
        for (const content of precious) {
            if (!kept.has(content)) {
                throw new Lost(`Lost ${content}`)
            }
        }
    }

    /** Nothing is in the folder but the samples' files, what the owner put there, and recovered copies. */
    function checkFolder(entries: FolderState['entries'], located: ReadonlyMap<LibraryPath, DiskFile>): void {
        const tracked = new Set([...located.values()].map(file => file.name))
        for (const name of files().filter(name => !tracked.has(name) && !name.includes('(recovered'))) {
            const content = lab.read(name)
            expect({name, content, isOwn: ownAt.has(asOwn(name, content))}).toEqual({name, content, isOwn: true})
        }
        for (const [name, {id, hash}] of entries) {
            const file = located.get(name)
            if (file && (records.get(id)?.deleted ?? true)) {
                // Only an edit may remain of a deleted sample, or what the store has lost.
                const content = lab.read(file.name)
                expect({name, content, mayStay: hashOf(content) !== hash || damaged.has(content)})
                    .toEqual({name, content, mayStay: true})
            }
        }
    }

    /** A path is reported only if it does not hold what the journal wants, for a reason. */
    function checkKept(
        name: LibraryPath, entries: FolderState['entries'], located: ReadonlyMap<LibraryPath, DiskFile>): void {
        if (name.includes('(recovered')) {
            // Unless the owner has removed it since.
            expect({name, known: lab.has(name) || cleared.has(name.toLowerCase())}).toEqual({name, known: true})
            return
        }
        const item = [...records.values()].find(each => !each.deleted && each.path === name)
        const entry = entries.get(name)
        if (item && entry?.id === item.id) {
            // The sample's own file, but of an older version, and edited or not to be replaced.
            const content = lab.read(located.get(name)?.name ?? name)
            expect({name, content, isOld: entry.hash !== item.content.hash}).toEqual({name, content, isOld: true})
            expect({name, content, mayStay: hashOf(content) !== entry.hash || damaged.has(content)})
                .toEqual({name, content, mayStay: true})
            return
        }
        const key = pathKey(name)
        // An empty folder of the owner's stays too.
        const inTheWay = lab.has(name) || files().map(pathKey)
            .some(other => other === key || other.startsWith(`${key}/`) || key.startsWith(`${other}/`))
        expect({name, inTheWay}).toEqual({name, inTheWay: true})
    }

    /** Damages a stored content and has the journal replace or delete all its samples: every file must stay. */
    async function checkDamage(): Promise<void> {
        const contents = [...state.entries].filter(([name, {hash}]) => isFile(name) && hashOf(lab.read(name)) === hash)
            .map(([name]) => lab.read(name))
        if (contents.length === 0) {
            return
        }
        const content = random.pick(contents)
        const stored = lab.store.pathOf(hashOf(content))
        fs.chmodSync(stored, 0o644)
        fs.writeFileSync(stored, random.chance(0.5) ? content.slice(1) : `${content.slice(1)}~`)
        damaged.add(content)
        const others = POOL.filter(other => other !== content)
        for (const item of [...records.values()].filter(({content: {hash}}) => hash === hashOf(content))) {
            const size = record(0, 'x', random.pick(others)).content
            records.set(item.id, random.chance(0.5) ? {...item, deleted: true} : {...item, content: size})
        }
        const copies = (): number => Object.values(lab.contents()).filter(each => each === content).length
        const before = copies()
        head++
        await projectAndKill(1 + random.below(4), 'rename', 'link', 'unlink')
        const result = await project()
        expect({content, copies: copies()}).toEqual({content, copies: before})
        await check(result)
    }

    /**
     * Projects while some folders are read-only: what is in them stays, and nothing else suffers. False if the
     * result was not saved.
     */
    async function projectAroundClosed(): Promise<boolean> {
        const folders = fs.readdirSync(lab.folder, {recursive: true, withFileTypes: true})
            .filter(entry => entry.isDirectory()).map(entry => path.join(entry.parentPath, entry.name))
            .filter(() => random.chance(0.5))
        const inside = (): string[] => files().filter(name => folders.includes(path.dirname(path.join(lab.folder, name))))
            .map(name => `${name}: ${lab.read(name)}`)
        const before = inside()
        folders.forEach(dir => fs.chmodSync(dir, 0o555))
        try {
            for (let count = random.below(3); count > 0; count--) {
                await projectAndKill()
                checkNothingLost()
                expect(inside()).toEqual(before)
            }
            const result = await project()
            checkNothingLost()
            checkAlike()
            expect(inside()).toEqual(before)
            await checkEntries(result)
            const isSaved = random.chance(0.5)
            if (isSaved) {
                state = result.state
                recorded = new Map()
            }
            return isSaved
        } finally {
            folders.forEach(dir => fs.chmodSync(dir, 0o755))
        }
    }

    /** Every entry has a file and a sample of its own, and what is not where it should be is reported. */
    async function checkEntries({state: {entries}, kept}: Projection): Promise<Map<LibraryPath, DiskFile>> {
        expect(lab.asideFiles()).toEqual([])
        const ids = [...entries.values()].map(entry => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        const located = locate((await listFolder(lab.folder)).files, entries.keys())
        expect(located.size).toBe(entries.size)
        for (const [name, {id}] of entries) {
            const item = records.get(id)
            const isRight = item !== undefined && !item.deleted && item.path === name
            const content = lab.read(located.get(name)?.name ?? name)
            const isOld = hashOf(content) === entries.get(name)?.hash
            if (isOld) {
                // The journal wanted this content at this very path, so the file is a sample's own now.
                alike.delete(inode(located.get(name)?.name ?? name))
            }
            const isTold = kept.includes(name) || (item !== undefined && !item.deleted && kept.includes(item.path))
            expect({name, content, isTold: isRight || !isOld || isTold}).toEqual({name, content, isTold: true})
        }
        for (const {id, path: name} of [...records.values()].filter(item => !item.deleted)) {
            expect({name, isTold: entries.get(name)?.id === id || kept.includes(name)}).toEqual({name, isTold: true})
        }
        return located
    }

    async function check(result: Projection): Promise<void> {
        checkNothingLost()
        const {entries} = result.state
        const located = await checkEntries(result)
        checkFolder(entries, located)
        checkAlike()
        result.kept.forEach(name => checkKept(name, entries, located))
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
            const content = lab.read(file.name)
            expect({name, content, isNew: newAt.has(content)}).toEqual({name, content, isNew: false})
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
        recorded = new Map()
        for (let count = random.below(4); count > 0; count--) {
            await changeFolder(true)
        }
        for (let count = random.below(5); count > 0; count--) {
            await changeJournal(true)
        }
        head++
        const settled = isRoot || random.chance(0.6) || await projectAroundClosed()
        if (random.chance(0.5)) {
            await killEarly(settled)
        }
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
                await changeJournal(false)
                head++
                // Files may be elsewhere by now, and what is noted is only about the change before.
                recorded = new Map()
            }
        }
        const result = await project()
        await check(result)
        const before = lab.contents()
        state = result.state
        recorded = new Map()
        const again = await project()
        expect(lab.contents()).toEqual(before)
        expect({written: again.written, removed: again.removed}).toEqual({written: 0, removed: 0})
        expect(new Map([...again.state.entries].sort())).toEqual(new Map([...state.entries].sort()))
        state = again.state
        cleared.clear()
    }
    if (random.chance(0.4)) {
        await checkDamage()
    }
}

const [first, count] = (process.env.PROJECTOR_SEEDS ?? '1:30').split(':').map(Number)

test(`nothing is lost or misplaced, whatever happens (${count} seeds from ${first})`, async () => {
    for (let seed = first; seed < first + count; seed++) {
        const lab = createSampleFolder(killableCloner)
        try {
            await live(seed, lab)
        } catch (e) {
            throw new Error(`Seed ${seed} (PROJECTOR_SEEDS=${seed}:1): ${e instanceof Error ? e.stack : String(e)}`)
        } finally {
            lab.remove()
        }
    }
}, 60000 + count * 1000)
