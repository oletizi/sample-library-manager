/**
 * Random sessions with the API: operations, stopped at random steps or killed at random file operations,
 * with the owner changing files between them. SESSION_SEEDS=<first>:<count> runs other seeds than the usual ones.
 */
import fs from "node:fs"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {ApplyResult, ApplyStep, SampleLibrary} from "@/manager/sample-library"
import {ChangeId, Operation, Plan} from "@/manager/types"
import {runAndKill} from "./kill-switch"
import {Contents, createLibraryLab, filesIn, hashes, LibraryLab, listed, stoppingAt} from "./library-lab"
import {isRoot} from "./locks"
import {createRandom} from "./random"
import {hashOf} from "./sample-folder"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

const FOLDERS = ['', 'A', 'A/B', 'C', 'C/D']
const NAMES = ['k.wav', 'l.wav', 'm', 'B']
const STEPS: readonly ApplyStep[] = ['stored', 'noted', 'committed', 'projected', 'state-saved']
/** What an operation may be refused with; anything else is a failure. */
const REFUSALS = ['PATH_TAKEN', 'UNRECORDED_EDITS', 'NOTHING_TO_DO', 'NOT_FOUND', 'BAD_PATH', 'STALE_PLAN',
    'MISSING_CONTENT']

/** What a session showed, so that the test can tell whether it tested anything. */
interface Tally {
    applied: number
    refused: number
    interrupted: number
    undoneCompletely: number
}

async function unlessRefused<T>(work: () => Promise<T>): Promise<T | null> {
    try {
        return await work()
    } catch (e) {
        if (e instanceof ManagerError && REFUSALS.includes(e.code)) {
            return null
        }
        throw e
    }
}

const sourcesOf = (plan: Plan | null): string[] => plan?.ingests.map(({source}) => source.normalize('NFC')) ?? []

async function session(seed: number, lab: LibraryLab, tally: Tally): Promise<void> {
    const random = createRandom(seed)
    let made = 0
    /** Every content the owner has made and not destroyed. */
    const precious = new Set<string>()
    /** Contents the owner wrote without changing size or time: only reading the file shows it, wherever it moves. */
    const secret = new Set<string>()
    /** Files over which the owner wrote one content, and where that is not recorded: their inodes, with the content. */
    const alike = new Map<number, string>()
    /** The plan of the last operation, if it was not refused. */
    let planned: Plan | null = null
    /** Files the owner removed that no change had a chance to put back. */
    const removed = new Set<string>()
    /** What the last change reported as kept; null if it was stopped too late to report it. */
    let kept: ReadonlySet<string> | null = new Set()
    /** Whether the store has lost anything. */
    let hasLost = false
    /** Folders that are read-only at the moment, and whether any ever was. */
    let closed: readonly string[] = []
    let hasClosed = false

    const randomPath = (): string => path.posix.join(random.pick(FOLDERS), random.pick(NAMES))
    const files = (): string[] => Object.keys(lab.snapshot())
    const inode = (file: string): number => fs.statSync(file).ino
    const at = (name: string): string => path.join(lab.folder, name)

    function hasRoom(name: string): boolean {
        const parents = name.split('/').slice(0, -1).map((_, index, all) => all.slice(0, index + 1).join('/'))
        return !lab.has(name) && parents.every(dir => !lab.has(dir) || fs.statSync(path.join(lab.folder, dir)).isDirectory())
    }

    /** `killed`: files may still be on their way, in the aside folder. */
    function checkNothingLost(killed = false): void {
        const aside = path.join(lab.data, 'aside')
        const held = new Set([...Object.values(lab.snapshot()),
            ...killed && fs.existsSync(aside) ? Object.values(filesIn(aside)) : []])
        const lost = [...precious].filter(content => !held.has(content) && !lab.isStored(content))
        expect(lost).toEqual([])
    }

    /** Every unrecorded one of several identical edits is still in the very file it was made in. */
    function checkAlike(): void {
        const found = new Map(Object.entries(lab.snapshot()).map(([name, content]) => [inode(at(name)), content]))
        for (const [file, content] of alike) {
            expect({file, content: found.get(file)}).toEqual({file, content})
        }
    }

    /** The owner gives up what a file holds. It counts as lost only if it is recorded, or elsewhere. */
    function giveUp(name: string): void {
        const content = lab.read(name)
        alike.delete(inode(at(name)))
        const elsewhere = Object.entries(lab.snapshot()).some(([other, held]) => other !== name && held === content)
        if (!elsewhere && !lab.isStored(content)) {
            precious.delete(content)
        }
    }

    /** The disk loses the stored copy of a file in the folder, which may then be the only one. */
    function loseStored(): void {
        const present = files()
        if (present.length > 0) {
            const hash = hashOf(lab.read(random.pick(present)))
            fs.rmSync(path.join(lab.data, 'store', hash.slice(0, 2), hash), {force: true})
            hasLost = true
        }
    }

    function setClosed(folders: readonly string[]): void {
        closed.forEach(dir => fs.chmodSync(dir, 0o755))
        folders.forEach(dir => fs.chmodSync(dir, 0o555))
        closed = folders
        hasClosed = hasClosed || folders.length > 0
    }

    function ownerChanges(): void {
        if (closed.length > 0) {
            return
        }
        const present = files()
        const kind = random.below(12)
        if (kind >= 10) {
            const content = `alike ${++made} by the owner`
            for (const name of present.filter(() => random.chance(0.6))) {
                giveUp(name)
                lab.write(name, content)
                precious.add(content)
                alike.set(inode(at(name)), content)
            }
        } else if (kind < 4 && present.length > 0) {
            const name = random.pick(present)
            const length = lab.read(name).length
            giveUp(name)
            if (kind === 0 && length > 8) {
                const content = `${++made}`.padStart(length, 's')
                lab.editSecretly(name, content)
                precious.add(content)
                secret.add(content)
            } else {
                const content = `edit ${++made} by the owner`
                lab.write(name, content)
                precious.add(content)
            }
        } else if (kind < 6 && present.length > 0) {
            const name = random.pick(present)
            giveUp(name)
            lab.remove(name)
            removed.add(name)
        } else if (kind >= 6) {
            const name = randomPath()
            if (hasRoom(name)) {
                const content = random.chance(0.2) && present.length > 0
                    ? lab.read(random.pick(present)) : `new ${++made} by the owner`
                lab.write(name, content)
                precious.add(content)
            }
        }
    }

    async function randomOperation(library: SampleLibrary): Promise<Operation> {
        const paths = (await library.list()).map(record => record.path)
        const somewhere = (): string => {
            const name = paths.length > 0 && random.chance(0.8) ? random.pick(paths) : randomPath()
            return random.chance(0.4) && name.includes('/') ? path.posix.dirname(name) : name
        }
        const changes = (await library.log()).filter(({kind}) => kind !== 'init')
        const kind = random.below(changes.length > 0 ? 10 : 6)
        if (kind === 0) {
            const content = `added ${++made}`
            const dir = `source ${made}`
            const sources = [lab.writeOutside(`${dir}/${random.pick(NAMES)}`, content)]
            // Outside the library it is the owner's own file, but the library must keep what it took in.
            return {kind: 'add', sources: random.chance(0.5) ? sources : [path.dirname(sources[0])], into: random.pick(FOLDERS)}
        }
        if (kind === 1 || kind === 2) {
            return {kind: 'move', from: somewhere(), to: random.chance(0.5) ? randomPath() : random.pick(FOLDERS.slice(1))}
        }
        if (kind === 3) {
            return {kind: 'delete', path: somewhere()}
        }
        if (kind <= 5) {
            const present = files()
            const one = random.chance(0.7) && present.length > 0 ? random.pick(present) : somewhere()
            return random.chance(0.5) ? {kind: 'record'} : {kind: 'record', paths: [one]}
        }
        const change = random.pick(changes).id
        const at = random.chance(0.2) ? {path: somewhere()} : {}
        return kind <= 7 ? {kind: 'undo', change, ...at} : {kind: 'redo', change, ...at}
    }

    /** Applies, perhaps with an interruption, and lets another program finish it. */
    async function applyOne(library: SampleLibrary, operation: Operation): Promise<ApplyResult | null> {
        const plan = await unlessRefused(() => library.plan(operation))
        planned = plan
        if (!plan) {
            tally.refused++
            return null
        }
        if (random.chance(0.2)) {
            ownerChanges()
        }
        const way = random.below(3)
        if (way === 0) {
            const result = await unlessRefused(() => library.apply(plan))
            tally[result ? 'applied' : 'refused']++
            return result
        }
        let stopped = true
        if (way === 1) {
            const stopping = await lab.open(stoppingAt(random.pick(STEPS)))
            const message = await unlessRefused(() => stopping.apply(plan).then(() => 'done', e => {
                if (e instanceof Error && e.message === 'stop') {
                    return 'stop'
                }
                throw e
            }))
            stopped = message === 'stop'
        } else {
            const dying = await lab.open()
            stopped = await runAndKill({left: 1 + random.below(60), afterwards: random.chance(0.5), only: []},
                () => unlessRefused(() => dying.apply(plan)))
        }
        checkNothingLost(true)
        if (stopped) {
            tally.interrupted++
        }
        if (random.chance(0.2)) {
            ownerChanges()
        }
        if (random.chance(0.3)) {
            const dying = await lab.open()
            await runAndKill({left: 1 + random.below(30), afterwards: random.chance(0.5), only: []}, () => dying.finishPending())
            checkNothingLost(true)
        }
        return (await lab.open()).finishPending()
    }

    /** The folder holds what the library lists, but for what the owner did and has not recorded. */
    async function check(library: SampleLibrary): Promise<void> {
        checkNothingLost()
        const {pending, scan, waiting: late} = await library.status()
        expect(pending).toBe(false)
        const found = lab.snapshot()
        const wanted = await listed(library)
        const waits = new Set(late)
        const edited = new Set(scan.edited.map(edit => edit.path))
        const unknown = new Set(scan.unknown)
        /** Contents of samples whose path is taken by something else: their files wait where they were. */
        const waiting = new Set<string>()
        for (const [name, hash] of Object.entries(wanted)) {
            if (!kept || kept.has(name)) {
                expect({name, waits: !kept || waits.has(name) || edited.has(name)}).toEqual({name, waits: true})
                waiting.add(hash)
            }
            if (!(name in found)) {
                expect({name, explained: removed.has(name) || waits.has(name)}).toEqual({name, explained: true})
            } else if (hashOf(found[name]) !== hash) {
                const isSecret = secret.has(found[name])
                const isOlder = (hasLost || hasClosed) && waits.has(name)
                expect({name, explained: edited.has(name) || unknown.has(name) || isSecret || isOlder, content: found[name],
                    isOwn: precious.has(found[name]) || isOlder}).toEqual({name, explained: true, content: found[name], isOwn: true})
            }
        }
        for (const [name, content] of Object.entries(found).filter(([name]) => !(name in wanted))) {
            // The last copy of a deleted sample stays, and so may an older version whose place is taken.
            const isLastCopy = hasLost && (!kept || kept.has(name) || waits.size > 0)
            const isExplained = edited.has(name) || unknown.has(name) || secret.has(content)
                || waiting.has(hashOf(content)) || isLastCopy || (hasClosed && (!kept || kept.has(name)))
            expect({name, explained: isExplained}).toEqual({name, explained: true})
        }
    }

    /** Records all there is, then undoes every change, the newest first. */
    async function undoEverything(library: SampleLibrary, original: Contents): Promise<void> {
        // Shows the secret edits.
        files().forEach((name, index) => fs.utimesSync(path.join(lab.folder, name), 2e9 + index, 2e9 + index))
        const last = await unlessRefused(async () => library.apply(await library.plan({kind: 'record'})))
        let isComplete = !hasLost && (last?.skipped.length ?? 0) + (last?.kept.length ?? 0) === 0
        const {scan} = await library.status()
        isComplete = isComplete && scan.edited.length + scan.unknown.length === 0
        const changes: ChangeId[] = (await library.log()).filter(({kind}) => kind !== 'init').map(({id}) => id)
        for (const change of changes) {
            const result = await unlessRefused(async () => library.apply(await library.plan({kind: 'undo', change})))
            isComplete = isComplete && result !== null && result.skipped.length + result.kept.length === 0
            checkNothingLost()
        }
        if (isComplete) {
            tally.undoneCompletely++
            expect(await listed(library)).toEqual(hashes(original))
            // With nothing to undo, nothing has put back the missing files either.
            if (changes.length > 0) {
                expect(lab.snapshot()).toEqual(original)
            }
        }
    }

    const original: Contents = {'k.wav': 'first', 'A/k.wav': 'the second', 'A/B/l.wav': 'the second', 'C/m': 'fourth one'}
    Object.values(original).forEach(content => precious.add(content))
    const settled = {settleMs: 0}
    const library = await lab.init(original, settled)
    for (let round = 0; round < 7; round++) {
        for (let count = random.below(3); count > 0; count--) {
            ownerChanges()
        }
        if (random.chance(0.05)) {
            loseStored()
        }
        const {head} = await library.status()
        const removedBefore = [...removed]
        removed.clear()
        const recordable = files().map(name => [at(name), inode(at(name))] as const)
        if (!isRoot && random.chance(0.25)) {
            setClosed([...new Set(files().map(name => path.dirname(at(name))))]
                .filter(dir => dir !== lab.folder && random.chance(0.6)))
        }
        try {
            await change(head, removedBefore, recordable)
        } finally {
            setClosed([])
        }
    }
    await undoEverything(library, original)

    /** One random operation and the checks after it. */
    async function change(head: ChangeId, removedBefore: readonly string[],
        recordable: readonly (readonly [string, number])[]): Promise<void> {
        const result = await applyOne(library, await randomOperation(library))
        if ((await library.status()).head !== head) {
            // Those removed before it are to be back; those removed since may wait for the next change.
            kept = result && new Set(result.kept)
            const sources = new Set(sourcesOf(planned))
            recordable.filter(([file]) => sources.has(file)).forEach(([, file]) => alike.delete(file))
        } else {
            removedBefore.forEach(name => removed.add(name))
        }
        checkAlike()
        await check(library)
    }
}

const [first, count] = (process.env.SESSION_SEEDS ?? '1:2').split(':').map(Number)

test(`sessions keep what the owner made and can be undone (${count} seeds from ${first})`, async () => {
    const tally: Tally = {applied: 0, refused: 0, interrupted: 0, undoneCompletely: 0}
    for (let seed = first; seed < first + count; seed++) {
        const lab = createLibraryLab()
        try {
            await session(seed, lab, tally)
        } catch (e) {
            throw new Error(`Seed ${seed} (SESSION_SEEDS=${seed}:1): ${e instanceof Error ? e.stack : String(e)}`)
        } finally {
            lab.cleanUp()
        }
    }
    if (process.env.SESSION_SEEDS) {
        console.log(tally)
    } else {
        Object.entries(tally).forEach(([what, times]) => expect({what, happened: times > 0}).toEqual({what, happened: true}))
    }
}, 60000 + count * 10000)
