/** What the owners of the machines of a random session do: every kind of change, and files that they do not record. */
import fs from "node:fs"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {pathKey} from "@/manager/paths"
import {ApplyResult, LibraryDeps, SampleLibrary} from "@/manager/sample-library"
import {ContentHash, FolderChoice, LibraryPath, Operation} from "@/manager/types"
import {bringIn, choose, comparisonOf, importOf, oldFolder} from "../manager/import-lab"
import {Contents} from "../manager/library-lab"
import {Random} from "../manager/random"
import {hashOf} from "../manager/sample-folder"
import {Fleet, Station} from "./fleet"
import {checkOwners} from "./fleet-checks"
import {checkFolder} from "./fleet-end"
import {checkToFetch} from "./fleet-part"
import {samples, ShownSample, stored, versions} from "./fleet-reading"
import {isNoted} from "./fleet-rules"

/** In every older copy. It is never taken in. */
const METADATA = 'metadata of the older copy'
const FOLDERS = ['', 'Drums', 'Drums/Kicks', 'Bass']
const NAMES = ['kick.wav', 'snare.wav', 'hat', 'Kicks', 'straße.wav']
/** What an operation of an owner may be refused with. Another command can be at work at the same time only where a test does that. */
const REFUSALS = ['PATH_TAKEN', 'UNRECORDED_EDITS', 'NOTHING_TO_DO', 'NOT_FOUND', 'BAD_PATH', 'MISSING_CONTENT']

/** Does one thing at random, and gives what that was; null if there was nothing to do it with. */
export type Doing = (station: Station) => Promise<string | null>
/** The same with two machines that know nothing of what the other one does. */
export type DoingBoth = (one: Station, other: Station) => Promise<string | null>

/** How an operation is tried. */
export interface Trying {
    /** What it may be refused with beside the usual. */
    readonly also?: readonly string[]
    readonly deps?: Partial<LibraryDeps>
    /** Whether something else is at work on the machine, so that its folder cannot be judged at once. */
    readonly isCrowded?: boolean
}

export interface Owners {
    readonly alone: Readonly<Record<string, Doing>>
    readonly together: Readonly<Record<string, DoingBoth>>
    /** Without any of this, for use while a sync runs: what the lock refuses is no failure then. */
    change(station: Station, isLockedFine?: boolean): Promise<string>
    /** Does the operation and looks at what came of it. Gives the code that it was refused with, if it was. */
    tryTo(station: Station, operation: Operation, how?: Trying): Promise<ApplyResult | string>
    /** The same, told in words. */
    doing(station: Station, operation: Operation): Promise<string>
    /** The owner edits the file of a sample, which has the content that is given with it, and leaves it so. */
    edit(station: Station, sample: ShownSample, content: string): void
    /** The same, and he records it. */
    record(station: Station, name: LibraryPath, content: string): Promise<string>
    /** A content that nobody has had yet. */
    text(what: string): string
    /** The samples whose file is as it was recorded. */
    clean(station: Station): readonly ShownSample[]
    /** Somewhere in the usual folders, or a place that never was. */
    newPath(): LibraryPath
    freshName(what: string): LibraryPath
    /** Without a content, with one that nobody has had yet. */
    add(station: Station, name: LibraryPath, content?: string): Promise<string>
    /** Adds the audio of a sample once more, if there is one with such audio. Gives which it was. */
    addAgain(station: Station, isWanted: (hash: ContentHash) => boolean): Promise<ContentHash | null>
}

export function createOwners(fleet: Fleet, random: Random): Owners {
    let made = 0

    function text(what: string): string {
        const content = `${what} ${++made}`
        fleet.texts.set(hashOf(content), content)
        return content
    }

    async function tryTo(station: Station, operation: Operation, {also = [], deps, isCrowded = false}: Trying = {}): Promise<ApplyResult | string> {
        const library: SampleLibrary = await fleet.open(station, deps)
        try {
            const plan = await library.plan(operation)
            const result = await library.apply(plan)
            // An undo of which nothing could be done makes no change.
            const isDone = operation.kind === 'hold' || operation.kind === 'release' || result.change !== plan.expectedHead
            if (isNoted(operation) && fleet.noteTyped(station, operation) !== isDone) {
                throw new Error(`${station.name} has not recorded what was typed: ${JSON.stringify(operation)}`)
            }
            if (!isCrowded) {
                checkOwners(station, fleet)
                const lacking = checkToFetch(station, fleet, plan, result)
                if (result.change !== plan.expectedHead) {
                    checkFolder(station, fleet, lacking)
                }
            }
            return result
        } catch (e) {
            if (e instanceof ManagerError && [...REFUSALS, ...also].includes(e.code)) {
                return e.code
            }
            throw e
        }
    }

    /** Null if the operation was refused, otherwise how many samples it was about. */
    async function apply(station: Station, operation: Operation, how?: Trying): Promise<number | null> {
        const result = await tryTo(station, operation, how)
        return typeof result === 'string' ? null : result.affected
    }

    const told = (what: string, affected: number | null): string => `${what}${affected === null ? ' (refused)' : ''}`
    const doing = async (station: Station, operation: Operation): Promise<string> =>
        told(JSON.stringify({...operation, sources: undefined}), await apply(station, operation))

    const isFile = ({lab}: Station, name: string): boolean => lab.has(name) && fs.statSync(path.join(lab.folder, name)).isFile()
    /** The samples whose file is as it was recorded, by path so that a seed always finds the same. */
    const clean = (station: Station): readonly ShownSample[] => samples(station.lab)
        .filter(({path: name, hash}) => isFile(station, name) && hashOf(station.lab.read(name)) === hash)
        .sort((a, b) => a.path < b.path ? -1 : 1)
    const pickClean = (station: Station): ShownSample | null => {
        const found = clean(station)
        return found.length === 0 ? null : random.pick(found)
    }
    /** A sample with a clean file on both, at the same path. */
    function shared(one: Station, other: Station): ShownSample | null {
        const there = new Set(clean(other).map(({id, path: name, hash}) => `${id} ${name} ${hash}`))
        const found = clean(one).filter(({id, path: name, hash}) => there.has(`${id} ${name} ${hash}`))
        return found.length === 0 ? null : random.pick(found)
    }

    const newPath = (): LibraryPath => path.posix.join(random.pick(FOLDERS), random.pick(NAMES))

    function hasRoom({lab}: Station, name: string): boolean {
        const above = name.split('/').slice(0, -1).map((_, index, all) => all.slice(0, index + 1).join('/'))
        return !lab.has(name) && above.every(dir => !lab.has(dir) || fs.statSync(path.join(lab.folder, dir)).isDirectory())
    }

    function addText({lab}: Station, name: LibraryPath, content: string): Operation {
        const folder = path.posix.dirname(name)
        return {kind: 'add', sources: [lab.writeOutside(`${++made}/${path.posix.basename(name)}`, content)], into: folder === '.' ? '' : folder}
    }

    /** The owner edits a file and leaves it so. */
    function edit(station: Station, {id, path: name, hash}: ShownSample, content: string): void {
        station.lab.write(name, content)
        station.known.own.set(name, {content, sample: id, base: hash})
    }

    async function record(station: Station, name: LibraryPath): Promise<string> {
        return told(`edit ${name}`, await apply(station, {kind: 'record', paths: [name]}))
    }

    const add = async (station: Station, name: LibraryPath, content = text('added')): Promise<string> =>
        told(`add ${name}`, await apply(station, addText(station, name, content)))

    async function changeOf(station: Station, wanted: readonly string[]): Promise<Operation | null> {
        const changes = (await (await fleet.open(station)).log()).filter(({kind}) => wanted.includes(kind))
        return changes.length === 0 ? null : {kind: 'undo', change: random.pick(changes).id}
    }

    /** An older copy with something of everything: the same, older versions, other places, other content, and new. */
    function drifted(station: Station): {folder: string; choices: readonly FolderChoice[]} {
        const known = [...versions(station.lab)].sort().flatMap(hash => fleet.texts.get(hash) ?? [])
        const files: Contents = Object.fromEntries([
            ...clean(station).filter(() => random.chance(0.4))
                .map(({path: name}) => [name, random.chance(0.6) ? station.lab.read(name) : random.pick(known)]),
            [`Old/${random.pick(NAMES)}`, random.pick(known)], ['Old/new', text('of old')], ['Old/new.asd', METADATA],
            [`${newPath()}.old`, random.pick(known)],
            ...clean(station).slice(0, 1).map(({path: name}) => [name, text('other')]),
        ])
        // A sample can have the name that a folder had, and no disk has both.
        const names = Object.keys(files)
        const possible = Object.fromEntries(Object.entries(files).filter(([name]) => !names.some(other => pathKey(name).startsWith(`${pathKey(other)}/`))))
        const folder = oldFolder(station.lab, possible, `old-${++made}`)
        const both = random.pick([choose('moved', ''), []])
        const added = choose(random.pick(['copies', 'leave'] as const), '')
        return {folder, choices: [...both, ...added, ...random.chance(0.5) ? choose('copies', 'Old') : []]}
    }

    /** Takes the older copy in, twice. The second time nothing is left to do, and all of it is held in truth. */
    async function takeIn(station: Station, folder: string, choices: readonly FolderChoice[], times: number): Promise<void> {
        for (let time = 1; time <= times; time++) {
            const library = await fleet.open(station)
            if (time > 1) {
                const {deltas, ingests} = await library.plan(importOf(folder, ...choices))
                expect({name: station.name, time, deltas, ingests}).toEqual({name: station.name, time, deltas: [], ingests: []})
            }
            const {allHeld, unusable, metadataFiles} = comparisonOf(await bringIn(library, folder, ...choices))
            const store = stored(station.lab)
            const lacking = fs.readdirSync(folder, {recursive: true, encoding: 'utf8'}).map(name => path.join(folder, name))
                .filter(file => fs.statSync(file).isFile()).filter(file => {
                    const content = fs.readFileSync(file, 'utf8')
                    return content !== METADATA && !store.get(hashOf(content))?.isSound
                })
            const isTaken = versions(station.lab).has(hashOf(METADATA)) || store.has(hashOf(METADATA))
            expect({name: station.name, allHeld, lacking, metadataFiles, isTaken})
                .toEqual({name: station.name, allHeld: unusable.length === 0, lacking: [], metadataFiles: 1, isTaken: false})
        }
    }

    const alone: Record<string, Doing> = {
        add: station => add(station, newPath()),
        async addDuplicate(station) {
            const sample = pickClean(station)
            return sample && told(`add ${sample.path} again elsewhere`,
                await apply(station, addText(station, newPath(), station.lab.read(sample.path))))
        },
        async edit(station) {
            const sample = pickClean(station)
            if (sample === null) {
                return null
            }
            edit(station, sample, text('edit'))
            return record(station, sample.path)
        },
        async leaveEdit(station) {
            const sample = pickClean(station)
            if (sample !== null) {
                edit(station, sample, text('unrecorded edit'))
            }
            return sample && `edit ${sample.path} and leave it`
        },
        async leaveNew(station) {
            const name = newPath()
            const isTaken = samples(station.lab).some(sample => sample.path.toLowerCase() === name.toLowerCase())
            if (isTaken || !hasRoom(station, name)) {
                return null
            }
            const content = text('unrecorded file')
            station.lab.write(name, content)
            station.known.own.set(name, {content, sample: null, base: null})
            return `write ${name} and leave it`
        },
        async recordAll(station) {
            return station.known.own.size === 0 ? null : doing(station, {kind: 'record'})
        },
        async move(station) {
            const sample = pickClean(station)
            return sample && doing(station, {kind: 'move', from: sample.path, to: newPath()})
        },
        async moveFolder(station) {
            const folders = [...new Set(samples(station.lab).map(({path: name}) => path.posix.dirname(name)))].filter(name => name !== '.').sort()
            const places = [`Moved ${++made}`, ...FOLDERS.filter(name => name !== '')]
            return folders.length === 0 ? null : doing(station, {kind: 'move', from: random.pick(folders), to: random.pick(places)})
        },
        async renameCase(station) {
            const sample = pickClean(station)
            if (sample === null) {
                return null
            }
            const {dir, base} = path.posix.parse(sample.path)
            // An ß has another number of letters in capitals.
            const other = base.includes('ß') ? base.replace('wav', 'WAV') : base === base.toUpperCase() ? base.toLowerCase() : base.toUpperCase()
            return doing(station, {kind: 'move', from: sample.path, to: path.posix.join(dir, other)})
        },
        async remove(station) {
            const sample = pickClean(station)
            return sample && doing(station, {kind: 'delete', path: sample.path})
        },
        async moveByHand(station) {
            const sample = pickClean(station)
            const to = `By hand ${++made}.wav`
            if (sample === null) {
                return null
            }
            const {lab} = station
            fs.renameSync(path.join(lab.folder, sample.path), path.join(lab.folder, to))
            return told(`move ${sample.path} to ${to} by hand, and record`, await apply(station, {kind: 'record'}))
        },
        async removeByHand(station) {
            const sample = pickClean(station)
            if (sample !== null) {
                station.lab.remove(sample.path)
                station.known.removed.add(sample.id)
            }
            return sample && `remove ${sample.path} by hand`
        },
        async undo(station) {
            const operation = await changeOf(station, ['add', 'edit', 'move', 'delete', 'redo'])
            return operation && doing(station, operation)
        },
        async redo(station) {
            const operation = await changeOf(station, ['undo'])
            return operation?.kind === 'undo' ? doing(station, {...operation, kind: 'redo'}) : null
        },
        async resolve(station) {
            const {conflicts} = await (await fleet.open(station)).status()
            return conflicts.length === 0 ? null : doing(station, {kind: 'resolve', path: random.chance(0.3) ? '' : random.pick(conflicts).path})
        },
        async importTwice(station) {
            const {folder, choices} = drifted(station)
            await takeIn(station, folder, choices, 2)
            return `import an older copy twice, with ${JSON.stringify(choices)}`
        },
    }

    const together: Record<string, DoingBoth> = {
        async editBoth(one, other) {
            const sample = shared(one, other)
            const same = random.chance(0.3) ? text('the same edit') : null
            for (const station of sample ? [one, other] : []) {
                if (sample) {
                    edit(station, sample, same ?? text('rival edit'))
                    await record(station, sample.path)
                }
            }
            return sample && `both edit ${sample.path}${same ? ' alike' : ''}`
        },
        async moveBoth(one, other) {
            const sample = shared(one, other)
            const isSame = random.chance(0.3)
            const places = [`Place ${++made}.wav`, `Place ${isSame ? made : ++made}.wav`]
            return sample && `both move: ${[await doing(one, {kind: 'move', from: sample.path, to: places[0]}),
                await doing(other, {kind: 'move', from: sample.path, to: places[1]})].join(' and ')}`
        },
        async editAndDelete(one, other) {
            const sample = shared(one, other)
            if (sample === null) {
                return null
            }
            edit(one, sample, text('edit of what is deleted'))
            return `${await record(one, sample.path)} and ${await doing(other, {kind: 'delete', path: sample.path})}`
        },
        async leaveEditOfDeleted(one, other) {
            const sample = shared(one, other)
            if (sample === null) {
                return null
            }
            edit(one, sample, text('unrecorded edit of what changes'))
            return `edit ${sample.path} and leave it, while the other does ${await doing(other, random.chance(0.5)
                ? {kind: 'delete', path: sample.path} : {kind: 'move', from: sample.path, to: `Gone ${++made}.wav`})}`
        },
        async deleteBoth(one, other) {
            const sample = shared(one, other)
            const [first, second] = [one, other].map(station => () => sample && doing(station, {kind: 'delete', path: sample.path}))
            return sample && `both ${await first()} and ${await second()}`
        },
        async addBoth(one, other) {
            const [name, isSame] = [`Both ${++made}.wav`, random.chance(0.4)]
            const contents = [text('added by both'), text('added by both')]
            await apply(one, addText(one, name, contents[0]))
            await apply(other, addText(other, random.chance(0.3) ? name.toUpperCase() : name, contents[isSame ? 0 : 1]))
            return `both add ${name}${isSame ? ' alike' : ''}`
        },
        async fileAndFolder(one, other) {
            const name = `Thing ${++made}`
            return `${await add(one, name)} and ${await add(other, `${name}/kick.wav`)}`
        },
        async inTheWay(one, other) {
            const name = `Way ${++made}.wav`
            const content = text('unrecorded file in the way')
            one.lab.write(name, content)
            one.known.own.set(name, {content, sample: null, base: null})
            return `write ${name} and leave it, while the other does ${await add(other, random.chance(0.3) ? `${name}/inside.wav` : name)}`
        },
        async importBoth(one, other) {
            const {folder, choices} = drifted(one)
            await takeIn(one, folder, choices, 1)
            await takeIn(other, folder, choices, 1)
            return `both import the same older copy, with ${JSON.stringify(choices)}`
        },
    }

    return {
        alone, together, add,
        async record(station, name, content) {
            const sample = clean(station).find(({path: at}) => at === name)
            if (sample === undefined) {
                throw new Error(`${station.name} has no such file as it was recorded: ${name}`)
            }
            edit(station, sample, content)
            return record(station, name)
        },
        tryTo, doing, edit, text, clean, newPath,
        freshName: what => `${what} ${++made}`,
        async addAgain(station, isWanted) {
            const found = clean(station).filter(({hash}) => isWanted(hash))
            if (found.length === 0) {
                return null
            }
            const {path: name, hash} = random.pick(found)
            const affected = await apply(station, addText(station, `Again ${++made}.wav`, station.lab.read(name)))
            return affected === null ? null : hash
        },
        async change(station, isLockedFine = false) {
            const name = `Meanwhile ${++made}.wav`
            return told(`add ${name}`, await apply(station, addText(station, name, text('meanwhile')),
                {also: isLockedFine ? ['LOCKED', 'STALE_PLAN'] : [], isCrowded: isLockedFine}))
        },
    }
}
