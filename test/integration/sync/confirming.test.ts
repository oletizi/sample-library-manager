/** Asking an archive to read what it has. Audio is let go of on the strength of the answer, so it may never say too much. */
import {createHash, randomUUID} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {openParts} from "@/manager/library-parts"
import {saveMachine} from "@/manager/machine-file"
import {readToConfirm} from "@/manager/sync/confirming"
import {TransferLimits} from "@/manager/sync/audio-transfer"
import {createPeerLink, PeerLink} from "@/manager/sync/peer-link"
import {createSession, Session} from "@/manager/sync/session"
import {Content} from "@/manager/types"
import {refusal, runner} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {contentOf, depsOf, overwrite, put, storedAt, timesAsked, withProgram} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, expectDone, peersOf, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

const GIB = 1024 ** 3

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const partsOf = (machine: LabMachine) => openParts(machine.folder, runner, () => new Date())
const damagedList = (machine: LabMachine): string => path.join(machine.data, 'damaged-audio')
const hashesOf = (...texts: readonly string[]): ReadonlySet<string> => new Set(texts.map(hashOf))

async function setArchive(machine: LabMachine, archive: boolean): Promise<void> {
    await (await machine.open()).setArchive(archive)
}

/** An archive and a machine that knows it. With lines, by a program in front of its own; see `withProgram`. */
async function archiveAnd(...lines: readonly string[]): Promise<{studio: LabMachine; laptop: LabMachine; front: string}> {
    const {studio, laptop} = await lab.pair()
    await setArchive(studio, true)
    const front = `front-${studio.name}`
    if (lines.length > 0) {
        await lab.connect(laptop, withProgram(machines, studio, front, ...lines))
    }
    return {studio, laptop, front}
}

interface Changed {
    readonly limits?: Pick<TransferLimits, 'files' | 'bytes'>
    /** Puts something in the place of the link to the other machine. */
    readonly link?: (link: PeerLink) => PeerLink
}

/** A session with the one machine that this one knows, as a sync has it. */
async function sessionOf(from: LabMachine, {limits, link = given => given}: Changed = {}): Promise<Session> {
    const [known] = await peersOf(from)
    const {layout, journal} = await partsOf(from)
    const transfer = await depsOf(from, limits ? {limits: {...limits, idleS: 60}} : {})
    const session = createSession(known, link(createPeerLink(known, from.id, {runner, ssh: machines.ssh})),
        {layout, journal, transfer, now: () => new Date(), gitMs: 60_000})
    await session.greet()
    await session.recognize([])
    return session
}

/** Everything in the data of a machine, by a hash of it, with the times that show whether it was written. */
function traceOf(machine: LabMachine): Record<string, string> {
    const names = fs.readdirSync(machine.data, {recursive: true, encoding: 'utf8'}).sort()
    return Object.fromEntries(names.map(name => {
        const file = path.join(machine.data, name)
        const {mtimeMs} = fs.statSync(file)
        return [name, fs.statSync(file).isFile() ? `${mtimeMs} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}` : `${mtimeMs}`]
    }))
}

describe('what an archive confirms', () => {
    it('confirms what it reads with the right hash, and not what is missing, damaged with its size kept, or unreadable', async () => {
        const {studio, laptop} = await archiveAnd()
        put(studio, ['sound', 'spoiled', 'short', 'closed', 'other size'])
        overwrite(storedAt(studio, 'spoiled'), 'sPoiled')
        overwrite(storedAt(studio, 'short'), 'sho')
        fs.chmodSync(storedAt(studio, 'closed'), 0)
        const asked: readonly Content[] = [
            ...['kick', 'sound', 'spoiled', 'short', 'closed', 'gone'].map(contentOf), {hash: hashOf('other size'), size: 9},
        ]
        const answer = await machines.link(laptop, studio).confirm(asked)
        expect(answer).toEqual({
            asked: asked.length, machine: {id: studio.id, name: 'studio', archive: true}, sound: [hashOf('kick'), hashOf('sound')],
        })
        expect(await (await sessionOf(laptop)).confirm(asked)).toEqual(hashesOf('kick', 'sound'))
    })

    it('reads each time, whatever it has said or noted before', async () => {
        const {studio, laptop} = await archiveAnd()
        const session = await sessionOf(laptop)
        await session.send([contentOf('kick'), contentOf('snare')])
        expect(await session.confirm([contentOf('kick'), contentOf('snare')])).toEqual(hashesOf('kick', 'snare'))
        overwrite(storedAt(studio, 'kick'), '#ick')
        expect(await session.confirm([contentOf('kick'), contentOf('snare')])).toEqual(hashesOf('snare'))
        // What is on the list of damaged audio is not taken for damaged either, once it is not.
        overwrite(storedAt(studio, 'kick'), 'kick')
        expect(await session.confirm([contentOf('kick')])).toEqual(hashesOf('kick'))
    })

    it('changes nothing there if nothing is damaged', async () => {
        const {studio, laptop} = await archiveAnd()
        const before = traceOf(studio)
        expect(await machines.link(laptop, studio).confirm([contentOf('kick'), contentOf('gone')])).toMatchObject({sound: [hashOf('kick')]})
        expect(traceOf(studio)).toEqual(before)
    })

    it('notes the damage there, so that its next sync fetches that anew', async () => {
        const {studio, laptop} = await archiveAnd()
        overwrite(storedAt(studio, 'kick'), '#ick')
        await machines.link(laptop, studio).confirm(['kick', 'snare', 'gone'].map(contentOf))
        expect(fs.readFileSync(damagedList(studio), 'utf8')).toBe(`${hashOf('kick')}\n`)
        expectDone(await lab.sync(studio))
        expect(fs.readFileSync(storedAt(studio, 'kick'), 'utf8')).toBe('kick')
    })

    it('answers all the same if the damage cannot be noted', async () => {
        const {studio, laptop} = await archiveAnd()
        overwrite(storedAt(studio, 'kick'), '#ick')
        fs.mkdirSync(damagedList(studio))
        expect(await machines.link(laptop, studio).confirm([contentOf('kick'), contentOf('snare')])).toMatchObject({sound: [hashOf('snare')]})
    })
})

describe('who confirms', () => {
    it('a machine that is no archive any more confirms nothing', async () => {
        const {studio, laptop} = await archiveAnd()
        const session = await sessionOf(laptop)
        await setArchive(studio, false)
        expect(await machines.link(laptop, studio).confirm([contentOf('kick')])).toMatchObject({machine: {id: studio.id, archive: false}})
        expect(session.isArchive()).toBe(true)
        expect(await session.confirm([contentOf('kick')])).toEqual(new Set())
    })

    it('tells its role as it is after it has read, not before', async () => {
        const {studio} = await archiveAnd()
        const {layout, store, machine} = await partsOf(studio)
        const {machine: told, sound} = await readToConfirm(layout, {
            ...store,
            async confirm(hashes) {
                const read = await store.confirm(hashes)
                await saveMachine(layout.machine, {...machine, archive: false})
                return read
            },
        }, [contentOf('kick')])
        expect([told.archive, sound]).toEqual([false, [hashOf('kick')]])
    })

    it('a role that is taken away between two batches also takes the answers of the first', async () => {
        const away = path.join(machines.sshLab.home, 'no-archive.json')
        const {studio, laptop, front} = await archiveAnd(
            `if [ "$2" = confirm ] && [ $n -eq 2 ]; then cat '${away}' > "$(cat '${away}.place')"; fi`, 'exec $real "$@"')
        const {layout, machine} = await partsOf(studio)
        await saveMachine(away, {...machine, archive: false})
        fs.writeFileSync(`${away}.place`, layout.machine)
        const session = await sessionOf(laptop, {limits: {files: 1, bytes: GIB}})
        expect(await session.confirm(['kick', 'snare', 'sub'].map(contentOf))).toEqual(new Set())
        expect(timesAsked(machines, front, 'confirm')).toBe(2)
    })

    it('another machine that answers in its place confirms nothing, and ends the work with it', async () => {
        const {studio, laptop} = await archiveAnd()
        const attic = lab.twin(studio, 'attic')
        await setArchive(attic, true)
        await lab.connect(laptop, withProgram(machines, studio, `mixed-${studio.name}`,
            `if [ "$2" = confirm ] && [ $n -eq 2 ]; then exec ${attic.peer.program} "$@"; fi`, 'exec $real "$@"'))
        const session = await sessionOf(laptop, {limits: {files: 1, bytes: GIB}})
        expect(await session.confirm(['kick', 'snare', 'sub'].map(contentOf))).toEqual(new Set())
        expect([session.isOpen(), session.peer().problem]).toEqual([false, expect.stringContaining('Another machine answers')])
    })

    it('one that is no archive, was not greeted, or is out of reach is not asked', async () => {
        const {studio, laptop, front} = await archiveAnd('[ "$2" = hello ] && [ -e "$0.gone" ] && cut', 'exec $real "$@"')
        const {layout, journal} = await partsOf(laptop)
        const [known] = await peersOf(laptop)
        const fresh = createSession(known, createPeerLink(known, laptop.id, {runner, ssh: machines.ssh}),
            {layout, journal, transfer: await depsOf(laptop), now: () => new Date(), gitMs: 60_000})
        expect(await fresh.confirm([contentOf('kick')])).toEqual(new Set())

        const gone = `${known.program}.gone`
        fs.writeFileSync(gone, '')
        const unreached = await sessionOf(laptop)
        expect([unreached.isOpen(), await unreached.confirm([contentOf('kick')])]).toEqual([false, new Set()])
        fs.rmSync(gone)

        await setArchive(studio, false)
        expect(await (await sessionOf(laptop)).confirm([contentOf('kick')])).toEqual(new Set())
        expect(timesAsked(machines, front, 'confirm')).toBe(0)
    })

    it('a machine with protocol 1 is told to be updated', async () => {
        const {laptop, front} = await archiveAnd(
            `if [ "$2" = hello ] && [ $n -gt 1 ]; then $real "$@" | sed 's/"protocol":2/"protocol":1/'; exit; fi`, 'exec $real "$@"')
        const session = await sessionOf(laptop)
        expect(session.isOpen()).toBe(false)
        expect(session.peer().problem).toMatch(/speaks version 1 .* and this one version 2\. Update sample-library on studio/)
        expect(await session.confirm([contentOf('kick')])).toEqual(new Set())
        expect(timesAsked(machines, front, 'confirm')).toBe(0)
    })
})

describe('answers that are not whole', () => {
    it('a hash that was not asked for, one twice, or a wrong count is PEER_FAILED, and nothing is confirmed', async () => {
        const answer = path.join(machines.sshLab.home, 'confirm-answer')
        const {studio, laptop} = await archiveAnd(`if [ "$2" = confirm ]; then cat '${answer}'; exit; fi`, 'exec $real "$@"')
        const [known] = await peersOf(laptop)
        const link = createPeerLink(known, laptop.id, {runner, ssh: machines.ssh})
        const [kick, snare] = [contentOf('kick'), contentOf('snare')]
        const right = {asked: 2, machine: {id: studio.id, name: 'studio', archive: true}, sound: [kick.hash]}
        const answerWith = (value: unknown): void => fs.writeFileSync(answer, JSON.stringify(value))
        answerWith(right)
        expect(await link.confirm([kick, snare])).toEqual(right)
        const session = await sessionOf(laptop)
        expect(await session.confirm([kick, snare])).toEqual(new Set([kick.hash]))
        for (const wrong of [
            {...right, sound: [kick.hash, hashOf('other')]}, {...right, sound: [kick.hash, kick.hash]},
            {...right, asked: 1}, {...right, asked: 3}, {...right, asked: '2'},
            {...right, sound: kick.hash}, {...right, sound: [`${kick.hash} 4`]}, {...right, sound: [1]}, {...right, more: 1},
            {...right, machine: null}, {...right, machine: {...right.machine, archive: 1}}, {...right, machine: {...right.machine, id: 'x'}},
            {asked: 2, sound: [kick.hash]}, {asked: 2, held: [kick.hash], refused: []}, {}, null, [kick.hash],
        ]) {
            answerWith(wrong)
            const {code} = await refusal(link.confirm([kick, snare]))
            expect([wrong, code]).toEqual([wrong, 'PEER_FAILED'])
        }
        expect(session.peer().problem).toBeNull()
        expect(await session.confirm([kick, snare])).toEqual(new Set())
        // As with other trouble about audio, history can still be exchanged.
        expect([session.isOpen(), session.peer().problem]).toEqual([true, expect.stringContaining('did not answer as sample-library does')])
    })

    it('a connection cut in the second batch keeps the answers of the first', async () => {
        const {laptop, front} = await archiveAnd('[ "$2" = confirm ] && [ $n -eq 2 ] && cut', 'exec $real "$@"')
        const session = await sessionOf(laptop, {limits: {files: 1, bytes: GIB}})
        expect(await session.confirm(['kick', 'snare', 'sub'].map(contentOf))).toEqual(hashesOf('kick'))
        expect(timesAsked(machines, front, 'confirm')).toBe(2)
        expect([session.isOpen(), session.peer().problem]).toEqual([false, expect.stringContaining('connection')])
        expect(await session.confirm([contentOf('snare')])).toEqual(new Set())
        expect(timesAsked(machines, front, 'confirm')).toBe(2)
    })

    it('a batch that fails there keeps the answers of those before, and no more are asked', async () => {
        const failure = JSON.stringify({error: {code: 'COMMAND_FAILED', message: 'The disk is odd', details: []}})
        const {laptop, front} = await archiveAnd(`if [ "$2" = confirm ] && [ $n -eq 2 ]; then echo '${failure}'; exit 1; fi`, 'exec $real "$@"')
        const session = await sessionOf(laptop, {limits: {files: 1, bytes: GIB}})
        expect(await session.confirm(['kick', 'snare', 'sub'].map(contentOf))).toEqual(hashesOf('kick'))
        expect(timesAsked(machines, front, 'confirm')).toBe(2)
        expect([session.isOpen(), session.peer().problem]).toEqual([true, expect.stringContaining('The disk is odd')])
    })
})

it('asks for at most 1,000 files or 1 GiB at once, for a larger file alone, and for each content once', async () => {
    const {studio, laptop} = await archiveAnd()
    const batches: (readonly Content[])[] = []
    const session = await sessionOf(laptop, {
        link: link => ({
            ...link,
            async confirm(contents) {
                batches.push(contents)
                return {asked: contents.length, machine: {id: studio.id, name: 'studio', archive: true}, sound: contents.map(({hash}) => hash)}
            },
        }),
    })
    const some = (count: number, size: number): readonly Content[] => Array.from({length: count}, () => ({hash: hashOf(randomUUID()), size}))
    const [small, halves, large] = [some(1001, 1), some(3, GIB / 2), some(1, 3 * GIB)]
    const asked = [...small, ...halves, ...large, ...some(1, 1)]
    expect(await session.confirm([...asked, ...small])).toEqual(new Set(asked.map(({hash}) => hash)))
    expect(batches.map(batch => batch.length)).toEqual([1000, 2, 2, 1, 1])
    batches.length = 0
    expect(await session.confirm([])).toEqual(new Set())
    expect(batches).toEqual([])
})
