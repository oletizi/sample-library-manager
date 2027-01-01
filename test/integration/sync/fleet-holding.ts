/** What the owners of a random session do on machines that hold only some folders, and with samples whose audio is not there. */
import fs from "node:fs"
import path from "node:path"
import {ApplyResult, ApplyStep, LibraryDeps} from "@/manager/sample-library"
import {LibraryPath, Operation} from "@/manager/types"
import {Random} from "../manager/random"
import {hashOf} from "../manager/sample-folder"
import {Fleet, Station} from "./fleet"
import {Doing, DoingBoth, Owners} from "./fleet-changes"
import {replacedBy} from "./fleet-history"
import {belongingOf, checkHolding, storesOf} from "./fleet-part"
import {claimedByAny, headOf, samples, ShownSample, stored} from "./fleet-reading"
import {foldersOver, isBelow, isHeldBy, meanTheSame, Typed} from "./fleet-rules"

export interface Holders {
    readonly alone: Readonly<Record<string, Doing>>
    readonly together: Readonly<Record<string, DoingBoth>>
    /** One or two folders that have samples, other than the whole library. */
    someFolders(station: Station): readonly LibraryPath[]
    /** Something that the owner may type, which can also turn out to be refused. Null if there is no such folder. */
    choose(station: Station, kind: Typed['kind'], isOnly?: boolean): Typed | null
    /** The code with which it has to be refused as things are; null if it has to work. */
    refusalOf(station: Station, typed: Typed): string | null
    /** Types it, and requires that it is refused if and only if there is a reason. */
    type(station: Station, typed: Typed, deps?: Partial<LibraryDeps>): Promise<string>
    /** Reverses a change whose audio is not here, if there is one. */
    undoAway(station: Station): Promise<string | null>
}

export const told = (typed: Typed): string =>
    `${typed.kind}${typed.kind === 'hold' && typed.only ? ' only' : ''} ${typed.folders.map(folder => folder === '' ? 'all' : folder).join(', ')}`

export function createHolders(fleet: Fleet, random: Random, owners: Owners): Holders {
    const byPath = (some: readonly ShownSample[]): readonly ShownSample[] => [...some].sort((a, b) => a.path < b.path ? -1 : 1)
    const shownOn = ({lab}: Station): readonly ShownSample[] => byPath(samples(lab))
    const isHere = (station: Station): (sample: ShownSample) => boolean => {
        const {holds} = belongingOf(fleet, station)
        return ({path: name}) => holds(name)
    }
    const awayFrom = (station: Station): readonly ShownSample[] => shownOn(station).filter(sample => !isHere(station)(sample))

    /** The folders over some samples, without the whole library. */
    const foldersWith = (some: readonly ShownSample[]): readonly LibraryPath[] =>
        [...new Set(some.flatMap(({path: name}) => foldersOver(name)))].filter(folder => folder !== '').sort()

    function pickTwo(folders: readonly LibraryPath[]): readonly LibraryPath[] {
        return [...new Set([random.pick(folders), ...random.chance(0.4) ? [random.pick(folders)] : []])]
    }

    function choose(station: Station, kind: Typed['kind'], isOnly = false): Typed | null {
        const all = shownOn(station)
        const those = isOnly || random.chance(0.15) ? all : all.filter(sample => isHere(station)(sample) === (kind === 'release'))
        const folders = foldersWith(those)
        if (folders.length === 0) {
            return null
        }
        // The whole library now and then, and a name in other letters.
        const picked = random.chance(0.1) ? [''] : pickTwo(folders).map(folder => random.chance(0.15) ? folder.toUpperCase() : folder)
        return kind === 'release' ? {kind, folders: picked} : {kind, folders: picked, only: isOnly}
    }

    /** The samples that leave the folder of a machine by what is typed there. */
    function leavingBy({lab}: Station, typed: Typed): readonly ShownSample[] {
        const head = headOf(lab)
        const [before, after] = [fleet.rules.rulesOf(lab, lab.id, head), fleet.rules.after(lab, lab.id, head, typed)]
        return byPath(samples(lab)).filter(({path: name}) => isHeldBy(before, name) && !isHeldBy(after, name))
    }

    function refusalOf(station: Station, typed: Typed): string | null {
        const {lab, isArchive, known: {own}} = station
        if (isArchive) {
            return 'ARCHIVE_HOLDS_ALL'
        }
        const head = headOf(lab)
        const rules = fleet.rules.rulesOf(lab, lab.id, head)
        const isKnown = (folder: LibraryPath): boolean => folder === '' || samples(lab).some(({path: name}) => isBelow(name, folder))
            || rules.some(rule => rule.folder !== '' && isBelow(rule.folder, folder))
        if (!typed.folders.every(isKnown)) {
            // Such as one that a sync has brought the move of.
            return 'NOT_FOUND'
        }
        // Where choices stand side by side, the same once more settles that.
        if (meanTheSame(rules, fleet.rules.after(lab, lab.id, head, typed)) && !fleet.rules.belonging(lab, lab.id, head).isUnsettled) {
            return 'NOTHING_TO_DO'
        }
        const leaving = new Set(leavingBy(station, typed).map(({id}) => id))
        return [...own.values()].some(({sample}) => sample !== null && leaving.has(sample)) ? 'UNRECORDED_EDITS' : null
    }

    async function type(station: Station, typed: Typed, deps?: Partial<LibraryDeps>): Promise<string> {
        const expected = refusalOf(station, typed)
        const result = await owners.tryTo(station, typed, {also: ['ARCHIVE_HOLDS_ALL'], deps})
        const refused = typeof result === 'string' ? result : null
        expect({name: station.name, typed: told(typed), refused}).toEqual({name: station.name, typed: told(typed), refused: expected})
        if (refused === null) {
            fleet.count(`done: ${typed.kind === 'hold' && typed.only ? 'hold --only' : typed.kind}`)
            await checkHolding(station, fleet, storesOf(fleet), await (await fleet.open(station)).status())
        }
        return `${told(typed)}${refused === null ? '' : ` (refused: ${refused})`}`
    }

    /** Another program saves a file at just the moment when it is to leave the folder. */
    function savingLate(station: Station, typed: Typed): {readonly deps: Partial<LibraryDeps>; readonly name: LibraryPath} | null {
        const leaving = new Set(leavingBy(station, typed).map(({id}) => id))
        const files = owners.clean(station).filter(({id}) => leaving.has(id))
        if (files.length === 0 || refusalOf(station, typed) !== null) {
            return null
        }
        const [file, at] = [random.pick(files), random.pick<ApplyStep>(['stored', 'noted', 'committed'])]
        return {
            name: file.path,
            deps: {
                onStep: step => {
                    if (step === at) {
                        owners.edit(station, file, owners.text('edit saved late'))
                    }
                },
            },
        }
    }

    /** Of the changes that replaced something, those are taken whose audio can all be had, some of it only from an archive. */
    async function undoAway(station: Station): Promise<string | null> {
        const {name, lab, known: {damaged}} = station
        const [store, word] = [stored(lab), claimedByAny(lab)]
        // In the order of the history, as the names of the changes are others each time.
        const kindOf = new Map((await (await fleet.open(station)).log()).map(({id, kind}) => [id, kind]))
        const replaced = replacedBy(lab)
        const candidates = [...kindOf].filter(([change, kind]) => {
            const contents = replaced.get(change) ?? []
            return ['edit', 'delete', 'undo', 'redo'].includes(kind) && contents.some(hash => !store.has(hash))
                && contents.every(hash => store.has(hash) || word.has(hash)) && !contents.some(hash => damaged.has(hash))
        }).map(([change]) => change)
        if (candidates.length === 0) {
            return null
        }
        const change = random.pick(candidates)
        const operation: Operation = {kind: kindOf.get(change) === 'undo' ? 'redo' : 'undo', change}
        const result: ApplyResult | string = await owners.tryTo(station, operation)
        expect({name, operation, result}).not.toEqual({name, operation, result: 'MISSING_CONTENT'})
        const isDone = typeof result !== 'string'
        fleet.count('undone or redone without the audio', isDone ? 1 : 0)
        const later = isDone && result.toFetch.length > 0 && random.chance(0.6) ? await touchWaiting(station) : null
        return `${operation.kind} ${change.slice(0, 10)}, of which only an archive has the audio${isDone
            ? `, to be fetched: ${JSON.stringify(result.toFetch)}` : ` (refused: ${result})`}${later === null ? '' : `, then ${later}`}`
    }

    /** The owner does something to a file that waits for the audio of another version, or has the tool do it. */
    async function touchWaiting(station: Station): Promise<string | null> {
        const {lab, known: {own, removed, damaged}} = station
        const files = lab.snapshot()
        const [store, isOwn] = [stored(lab), new Set([...own.values()].map(({sample}) => sample))]
        const waiting = shownOn(station).filter(isHere(station))
            .filter(({id, path: name, hash}) => !store.has(hash) && hashOf(files[name] ?? '') !== hash && !isOwn.has(id) && !removed.has(id)
                && !own.has(name) && !damaged.has(hash))
        if (waiting.length === 0) {
            return null
        }
        const sample = random.pick(waiting)
        const {id, path: name} = sample
        const doing = random.pick(name in files ? ['edit', 'edit and record', 'move by hand', 'remove by hand', 'mv', 'rm'] : ['mv', 'rm'])
        fleet.count(`waiting file: ${doing}`)
        switch (doing) {
            case 'edit':
            case 'edit and record':
                owners.edit(station, {...sample, hash: hashOf(files[name])}, owners.text('edit of what waits'))
                return `edit ${name}, which waits${doing === 'edit' ? '' : `, and ${await owners.doing(station, {kind: 'record', paths: [name]})}`}`
            case 'move by hand': {
                const to = `${owners.freshName('By hand')}.wav`
                fs.renameSync(path.join(lab.folder, name), path.join(lab.folder, to))
                return `move ${name}, which waits, to ${to} by hand, and ${await owners.doing(station, {kind: 'record'})}`
            }
            case 'remove by hand':
                lab.remove(name)
                removed.add(id)
                return `remove ${name}, which waits, by hand`
            case 'mv':
                return owners.doing(station, {kind: 'move', from: name, to: owners.newPath()})
            default:
                return owners.doing(station, {kind: 'delete', path: name})
        }
    }

    async function choosing(station: Station, kind: Typed['kind'], isOnly = false): Promise<string | null> {
        const typed = choose(station, kind, isOnly)
        if (typed === null) {
            return null
        }
        const late = random.chance(0.25) ? savingLate(station, typed) : null
        const said = await type(station, typed, late?.deps)
        if (late === null) {
            return said
        }
        fleet.count('edited while it was to leave')
        return `${said}, while another program saves ${late.name}`
    }

    /** A folder with samples at the same places on both. */
    function sharedFolder(one: Station, other: Station): LibraryPath | null {
        const there = new Set(foldersWith(shownOn(other)))
        const found = foldersWith(shownOn(one)).filter(folder => there.has(folder))
        return found.length === 0 ? null : random.pick(found)
    }

    const aside = (): LibraryPath => random.pick([owners.freshName('Moved'), owners.freshName('Drums/Moved')])

    const alone: Record<string, Doing> = {
        hold: station => choosing(station, 'hold'),
        holdOnly: station => choosing(station, 'hold', true),
        release: station => choosing(station, 'release'),
        undoAway,
        touchWaiting,
        /** What is not here can be moved and deleted all the same. */
        async changeAway(station) {
            const away = awayFrom(station)
            if (away.length === 0) {
                return null
            }
            const {path: from} = random.pick(away)
            const [folder] = foldersOver(from)
            fleet.count('changed though not held')
            return owners.doing(station, random.pick<Operation>([
                {kind: 'delete', path: from}, {kind: 'move', from, to: owners.newPath()}, {kind: 'move', from, to: `${owners.freshName('Back')}.wav`},
                {kind: 'move', from: folder === '' ? from : folder, to: aside()},
            ]))
        },
        /** A new file where the library has a sample that is not here. It is no edit of that, and nothing takes its place. */
        async leaveWhereAway(station) {
            const free = awayFrom(station).filter(({path: name}) => !station.lab.has(name) && !foldersOver(name)
                .some(folder => folder !== '' && station.lab.has(folder) && !fs.statSync(path.join(station.lab.folder, folder)).isDirectory()))
            if (free.length === 0) {
                return null
            }
            const {path: name} = random.pick(free)
            const content = owners.text('unrecorded file where a sample is not held')
            station.lab.write(name, content)
            station.known.own.set(name, {content, sample: null, base: null})
            return `write ${name}, which is not held, and leave it`
        },
        async archiveRefuses() {
            const [archive] = fleet.stations
            const typed = choose(archive, random.pick(['hold', 'release']), random.chance(0.5))
            return typed && `on the archive: ${await type(archive, typed)}`
        },
    }

    const together: Record<string, DoingBoth> = {
        /** One takes or gives up a folder that the other moves elsewhere, or both move it. */
        async holdingAndMove(...both) {
            const [one, other] = both[0].isArchive ? [both[1], both[0]] : both
            const folder = sharedFolder(one, other)
            if (folder === null) {
                return null
            }
            const isHeld = belongingOf(fleet, one).holds(folder)
            const typed: Typed = isHeld ? random.pick<Typed>([{kind: 'release', folders: [folder]}, {kind: 'hold', folders: [folder], only: true}])
                : {kind: 'hold', folders: [folder], only: false}
            return `${await type(one, typed)} and ${await owners.doing(other, {kind: 'move', from: folder, to: aside()})}`
        },
        async moveFolderBoth(one, other) {
            const folder = sharedFolder(one, other)
            return folder && `both move: ${await owners.doing(one, {kind: 'move', from: folder, to: aside()})} and ${
                await owners.doing(other, {kind: 'move', from: folder, to: aside()})}`
        },
    }

    return {
        alone, together, choose, refusalOf, type, undoAway,
        someFolders: station => {
            const folders = foldersWith(shownOn(station))
            // One in the other would be the same as that alone.
            const picked = folders.length === 0 ? [] : pickTwo(folders)
            return picked.filter(folder => !picked.some(other => other !== folder && isBelow(folder, other)))
        },
    }
}
