/** Syncs of a random session in which a machine lets go of audio, or could: disturbed, killed, and with the owner at work meanwhile. */
import path from "node:path"
import {LibraryDeps} from "@/manager/sample-library"
import {ContentHash, LibraryPath} from "@/manager/types"
import {runner} from "../manager/library-lab"
import {Station} from "./fleet"
import {checkAlways} from "./fleet-checks"
import {checkFolder} from "./fleet-end"
import {isConfirm} from "./fleet-asking"
import {damageAnyhow, damageSecretly, without} from "./fleet-faults"
import {told} from "./fleet-holding"
import {belongingOf, idleIn, storeIn, storesOf} from "./fleet-part"
import {samples, ShownSample} from "./fleet-reading"
import {foldersOver, Typed} from "./fleet-rules"
import {SessionTools} from "./session-tools"

/** Something that the owner does on a machine; null if there is nothing to do it with. */
type Meanwhile = () => Promise<string | null>

export function holdingSyncs({fleet, random, owners, holders, names, note, tell, sync, afterKill, findDamage}: SessionTools):
    Record<string, () => Promise<string | null>> {
    const {stations} = fleet
    const [archive, ...others] = stations

    /** The stored audio that a machine could let go of. What a file in its folder has, or was made from, is none of it. */
    const idleOn = (station: Station): readonly ContentHash[] => [...idleIn(station, fleet, storesOf(fleet)).least].sort()

    /** A machine that knows the archive and has something to let go of. If need be, it releases a folder for that. */
    async function letting(): Promise<Station | null> {
        const able = others.filter(({knows}) => knows.has(archive))
        if (able.length === 0) {
            return null
        }
        const station = random.pick(able)
        if (idleOn(station).length === 0) {
            const typed = holders.choose(station, 'release')
            if (typed !== null) {
                note(`${names([station])}: ${await holders.type(station, typed)}`)
            }
        }
        return idleOn(station).length === 0 ? null : station
    }

    /** The live samples there that have one of these contents. */
    const samplesWith = ({lab}: Station, some: readonly ContentHash[]): readonly ShownSample[] =>
        samples(lab).filter(({hash}) => some.includes(hash)).sort((a, b) => a.path < b.path ? -1 : 1)

    /** What an owner may do while the archive reads. Most of it is about just what is being read. */
    function meanwhileOn(station: Station): Meanwhile {
        const asked = samplesWith(station, idleOn(station))
        const holdAgain: Meanwhile = async () => {
            if (asked.length === 0) {
                return null
            }
            const [folder] = foldersOver(random.pick(asked).path)
            const typed: Typed = {kind: 'hold', folders: [folder], only: false}
            return holders.type(station, typed)
        }
        const moveBack: Meanwhile = async () => {
            const to = `${owners.freshName('Back')}.wav`
            return asked.length === 0 || !belongingOf(fleet, station).holds(to) ? null
                : owners.doing(station, {kind: 'move', from: random.pick(asked).path, to})
        }
        const releaseMore: Meanwhile = async () => {
            const typed = holders.choose(station, 'release')
            return typed && holders.type(station, typed)
        }
        const leaveEdit: Meanwhile = async () => {
            const files = owners.clean(station)
            if (files.length === 0) {
                return null
            }
            const file = random.pick(files)
            owners.edit(station, file, owners.text('edit while the archive reads'))
            return `edit ${file.path} and leave it`
        }
        return random.pick([holdAgain, holdAgain, moveBack, releaseMore, leaveEdit])
    }

    /** Gives the exit code. The change that it made, if any, is noted. */
    async function typeInShell(station: Station, typed: Typed, killAt: number): Promise<{isKilled: boolean; isMade: boolean}> {
        const {lab} = station
        const expected = holders.refusalOf(station, typed)
        const words = [typed.kind, ...typed.kind === 'hold' && typed.only ? ['--only'] : [], '--yes', '--json',
            ...typed.folders.map(folder => path.join(lab.folder, folder))]
        const {isKilled, code, said} = await fleet.run(station, words, {killAt, afterwards: random.chance(0.5)})
        let isMade = fleet.noteTyped(station, typed)
        if (isKilled && !isMade) {
            // The git that it had started can still move the head.
            await fleet.quiet()
            isMade = fleet.noteTyped(station, typed)
        }
        const isAsExpected = isKilled ? !isMade || expected === null : isMade === (expected === null) && (code === 0 || code === 4) === isMade
        if (!isAsExpected) {
            throw new Error(`${station.name}: ${told(typed)} ended with ${code}, and ${isMade ? 'made a change' : 'made none'}, `
                + `where ${expected ?? 'no refusal'} was expected: ${said}`)
        }
        return {isKilled, isMade}
    }

    return {
        async archiveAway() {
            const from = await letting()
            if (from === null) {
                return null
            }
            const before = idleOn(from)
            const trouble = await sync(from, [], {ssh: without(fleet, [archive])})
            // Another machine can have brought a sample that belongs here and has some of it, so it is the store that counts.
            const store = storeIn(storesOf(fleet), from)
            expect({trouble, left: before.filter(hash => store.has(hash))}).toEqual({trouble: 1, left: before})
            tell('nothing let go of without the archive', before.length)
            return `${names([from])} syncs while the archive cannot be reached, with ${before.length} files to let go of`
        },
        async whileReading() {
            const from = await letting()
            if (from === null) {
                return null
            }
            const before = idleOn(from)
            const doing = meanwhileOn(from)
            let said: string | null = null
            let wasAsked = false
            const deps: Partial<LibraryDeps> = {
                runner: {
                    async run(command, args, options) {
                        if (!wasAsked && isConfirm(args)) {
                            wasAsked = true
                            said = await doing()
                        }
                        return runner.run(command, args, options)
                    },
                },
            }
            const trouble = await sync(from, [archive], deps, {isDisturbed: false, isChanged: true})
            // What the sync has brought can need all of it. That nothing went without being asked for is what `checkGone` tells.
            if (!wasAsked && trouble === 0 && before.some(hash => idleOn(from).includes(hash))) {
                throw new Error(`${from.name} had something to let go of, and has not asked the archive`)
            }
            tell('changed while the archive reads', said === null ? 0 : 1)
            return `${names([from])} syncs, and while the archive reads: ${said}`
        },
        async killedHolding() {
            const station = random.pick(others)
            const typed = holders.choose(station, random.pick(['hold', 'release', 'release']), random.chance(0.3))
            if (typed === null) {
                return null
            }
            // The change is in the history from about step 45 on, and after that the folder follows. Most are killed there.
            const killAt = random.chance(0.3) ? 1 + random.below(45) : 45 + random.below(55)
            const {isKilled, isMade} = await typeInShell(station, typed, killAt)
            tell(`${typed.kind} killed`, isKilled ? 1 : 0)
            tell(`${typed.kind} killed after it was recorded`, isKilled && isMade ? 1 : 0)
            const haste = isKilled ? await afterKill(station) : ''
            checkAlways(fleet)
            if (haste === '' && random.chance(0.6)) {
                // The next command finishes what was begun.
                const followed = await (await fleet.open(station)).finishPending()
                checkAlways(fleet)
                const isMissing = new Set(followed?.missing ?? [])
                const lacking = samples(station.lab).filter(({path: name}) => isMissing.has(name)).map(({hash}) => hash)
                if (followed !== null) {
                    checkFolder(station, fleet, new Set(lacking))
                }
            }
            return `${names([station])}: ${told(typed)}, killed at step ${killAt}${isKilled ? '' : ', which it does not have'}${haste}`
        },
        async killedLettingGo() {
            const from = await letting()
            if (from === null) {
                return null
            }
            const before = idleOn(from)
            // A file in the store shows the archive whose it is. It comes and goes before the first of the others goes.
            const how = {killAt: random.chance(0.2) ? 1 : 3 + random.below(before.length + 1), afterwards: random.chance(0.5), within: `${from.lab.data}/store/`}
            const {isKilled, code, said} = await fleet.run(from, ['sync', '--json', archive.name], how)
            if (!isKilled && code !== 0 && code !== 4) {
                throw new Error(`The sync ended with ${code}: ${said}`)
            }
            const store = storeIn(storesOf(fleet), from)
            const left = before.filter(hash => store.has(hash)).length
            tell('killed as it lets go', isKilled ? 1 : 0)
            tell('killed with a part let go of', isKilled && left > 0 && left < before.length ? 1 : 0)
            const haste = isKilled ? await afterKill(from, archive) : ''
            return `${names([from])} syncs, killed at step ${how.killAt} in its store${isKilled ? '' : ', which it does not have'}: `
                + `${left} of ${before.length} files are left${haste}`
        },
        async damagedReleased() {
            const from = await letting()
            if (from === null) {
                return null
            }
            const sound = idleOn(from).filter(hash => from.known.sound.has(hash) && !from.known.damaged.has(hash)
                && archive.known.sound.has(hash) && !archive.known.damaged.has(hash))
            if (sound.length === 0) {
                return null
            }
            const hash = random.pick(sound)
            const where = random.pick([[from], [archive], [archive], [from, archive]])
            // An archive finds out by itself what has another size, and gets it anew before it is asked to read.
            const isSecret = where.includes(archive) && random.chance(0.8)
            where.forEach(station => isSecret && station === archive ? damageSecretly(station, hash) : damageAnyhow(station, hash, random))
            tell(`released audio damaged ${where.length > 1 ? 'on both' : where[0] === archive ? 'on the archive' : 'here'}`)
            note(`${JSON.stringify(fleet.texts.get(hash))}, which ${names([from])} does not hold, is damaged on ${names(where)}`)
            if (!isSecret && random.chance(0.3)) {
                await findDamage(random.pick(where))
            }
            await sync(from, random.chance(0.5) ? [] : [archive])
            // If a merge has brought a sample that belongs here and has this audio, there is nothing to ask the archive.
            const mayGo = belongingOf(fleet, from).idle.has(hash)
            const isTwice = random.chance(0.5)
            if (isTwice) {
                // The archive knows now which copy is damaged, and gets a sound one if there is any here.
                // One that was put back to an earlier copy is first told to sync on the archive, and then nothing is asked.
                const trouble = await sync(from, [archive])
                expect({mended: !mayGo || trouble > 0 || where.includes(from) || storeIn(storesOf(fleet), archive).get(hash)?.isSound}).toEqual({mended: true})
            }
            return `${names([from])} syncs after that${isTwice ? ' twice' : ''}`
        },
        /** A folder goes and comes again, and meanwhile something in it is changed back for which only the archive has the audio. */
        async outAndIn() {
            const from = await letting()
            if (from === null) {
                return null
            }
            await sync(from, [archive])
            const undone = await holders.undoAway(from)
            const away = samples(from.lab).filter(({path: name}) => !belongingOf(fleet, from).holds(name))
                .map(({path: name}): LibraryPath => foldersOver(name)[0]).sort()
            const again = away.length === 0 ? null : await holders.type(from, {kind: 'hold', folders: [random.pick(away)], only: false})
            const touched = random.chance(0.5) ? await holders.alone.touchWaiting(from) : null
            return `${names([from])} syncs with the archive; then ${undone ?? 'there is nothing to undo without its audio'}; then ${again ?? 'nothing to hold'}${
                touched === null ? '' : `; then ${touched}`}`
        },
        /** Two samples that had the same audio at the same place one after the other have a record text in common. One is held, the other goes. */
        async sharedRecord() {
            const able = others.filter(({knows}) => knows.has(archive))
            const from = able.length === 0 ? null : random.pick(able)
            const kept = `${owners.freshName('Kept')}.wav`
            if (from === null || !belongingOf(fleet, from).holds(kept)) {
                return null
            }
            const shown = samples(from.lab)
            const files = owners.clean(from).filter(({path: name, hash}) => name.includes('/') && shown.filter(each => each.hash === hash).length === 1)
            if (files.length === 0) {
                return null
            }
            const {path: name} = random.pick(files)
            const content = from.lab.read(name)
            const said = [await owners.record(from, name, owners.text('edit of what moves')), await owners.doing(from, {kind: 'move', from: name, to: kept}),
                await owners.add(from, name, content)]
            said.push(await holders.type(from, {kind: 'release', folders: [foldersOver(name)[0]]}))
            await sync(from, [archive])
            return `${names([from])}: ${said.join('; ')}`
        },
        /** The file of an edit that is undone stays, with the later version, until the audio of the earlier one has come. */
        async editAndBack() {
            const able = others.filter(({knows}) => knows.has(archive))
            const from = able.length === 0 ? null : random.pick(able)
            const files = from === null ? [] : owners.clean(from).filter(({path: name}) => name.includes('/'))
            if (from === null || files.length === 0) {
                return null
            }
            const {path: name} = random.pick(files)
            const [folder] = foldersOver(name)
            const said = [await owners.record(from, name, owners.text('edit to be undone'))]
            const both: readonly Typed[] = [{kind: 'release', folders: [folder]}, {kind: 'hold', folders: [folder], only: false}]
            for (const typed of both) {
                said.push(await holders.type(from, typed))
                await sync(from, [archive])
            }
            said.push(await holders.undoAway(from) ?? 'there is nothing to undo without its audio')
            return `${names([from])}: ${said.join('; ')}`
        },
    }
}
