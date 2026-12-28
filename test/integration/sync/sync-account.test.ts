/** Whether what a sync and `status` say is true, also when a sync breaks off or something odd lies about. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {edit, journalOf} from "../manager/twin-lab"
import {put, withProgram} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {NOT_LISTENING} from "./ssh-lab"
import {
    add, changePeer, createSyncLab, doOn, expectDone, expectSame, FILES, headOf, KICK, lose, outcomeOf, peersOf, SyncLab,
} from "./sync-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const notRoot = process.getuid?.() === 0 ? it.skip : it
const sharingOf = async (machine: LabMachine) => (await (await machine.open()).status()).sharing
const archive = async (machine: LabMachine, isOne = true): Promise<void> => (await machine.open()).setArchive(isOne)
const front = (from: LabMachine, to: LabMachine, ...lines: readonly string[]) =>
    lab.connect(from, withProgram(machines, to, `account-${from.name}-${to.name}`, ...lines))
const git = (machine: LabMachine, ...args: readonly string[]): string =>
    execFileSync('git', [`--git-dir=${journalOf(machine)}`, ...args], {encoding: 'utf8'}).trim()

/** Puts what other programs leave behind into a folder and all below it. */
function litter(folder: string): void {
    for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
        if (entry.isDirectory()) {
            litter(path.join(folder, entry.name))
        }
    }
    fs.writeFileSync(path.join(folder, '.DS_Store'), 'of the Finder')
    fs.mkdirSync(path.join(folder, 'odd folder'))
    fs.writeFileSync(path.join(folder, 'odd folder', 'note.txt'), 'mine')
}

describe('stray files and folders in the library data', () => {
    it('are in the way of nothing', async () => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        expectDone(await lab.sync(laptop))
        expectDone(await lab.sync(studio))
        for (const machine of [studio, laptop]) {
            fs.mkdirSync(path.join(machine.data, 'incoming', 'fetched'), {recursive: true})
            fs.mkdirSync(path.join(machine.data, 'incoming', 'delivered'), {recursive: true})
            // Only what is not one of the journal's own folders, where git has a say.
            fs.readdirSync(machine.data).filter(name => name !== 'journal' && fs.statSync(path.join(machine.data, name)).isDirectory())
                .forEach(name => litter(path.join(machine.data, name)))
            for (const name of ['', 'refs', 'refs/machines', 'objects', 'hooks']) {
                fs.mkdirSync(path.join(journalOf(machine), name), {recursive: true})
                fs.writeFileSync(path.join(journalOf(machine), name, '.DS_Store'), 'of the Finder')
            }
            fs.writeFileSync(path.join(machine.data, '.DS_Store'), 'of the Finder')
        }
        expect(await sharingOf(studio)).toMatchObject({notArchived: [], unmerged: []})
        expect(await sharingOf(laptop)).toMatchObject({notArchived: [], unmerged: []})
        await edit(studio, KICK, 'kick, louder')
        await add(laptop, 'Hats/closed.wav', 'closed')
        expectDone(await lab.sync(laptop))
        expectDone(await lab.sync(studio))
        await expectSame({...FILES, [KICK]: 'kick, louder', 'Hats/closed.wav': 'closed'}, studio, laptop)
        for (const machine of [studio, laptop]) {
            // Newer versions of git tell of any file among the refs that is none, and check passes that on.
            ['refs', 'refs/machines'].forEach(name => fs.rmSync(path.join(journalOf(machine), name, '.DS_Store')))
            expect(await (await machine.open()).check()).toMatchObject({ok: true, journal: [], missing: [], oldVersions: []})
        }
    })

    it('a file where the store would have a folder holds no audio', async () => {
        const studio = await lab.machine('studio')
        await archive(studio)
        const [first] = fs.readdirSync(path.join(studio.data, 'store'))
        fs.rmSync(path.join(studio.data, 'store', first), {recursive: true})
        fs.writeFileSync(path.join(studio.data, 'store', first), 'a file')
        expect((await sharingOf(studio)).notArchived).toHaveLength(1)
        expect(await (await studio.open()).check()).toMatchObject({ok: false, missing: [expect.stringMatching(`^${first}`)]})
    })

    it('a list of an archive that cannot be read is named, with what to do', async () => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        await lab.sync(laptop)
        const list = path.join(laptop.data, 'archived', studio.id)
        fs.rmSync(list)
        fs.mkdirSync(list)
        await expect((await laptop.open()).status()).rejects.toMatchObject({code: 'BAD_RECORD', message: expect.stringContaining(list)})
    })
})

describe('an archive that is none any more', () => {
    it.each(['replaced', 'unmarked'])('is told of, with the command to run there: %s', async how => {
        const {studio, laptop} = await lab.pair()
        await archive(studio)
        expect(outcomeOf(await lab.sync(laptop), studio).note).toBeNull()
        expect((await lab.cli(laptop, 'status')).out).not.toContain('machine --archive')
        if (how === 'replaced') {
            const again = lab.twin(studio, 'again')
            await archive(again, false)
            fs.copyFileSync(again.config, studio.config)
        } else {
            await archive(studio, false)
        }
        const {code, out} = await lab.cli(laptop, 'sync')
        expect(code).toBe(0)
        expect(out).toMatch(/no longer.*archive[^]*sample-library machine --archive/)
        // From then on it is status that keeps telling.
        expect(outcomeOf(await lab.sync(laptop), studio).note).toBeNull()
        expect((await lab.cli(laptop, 'status')).out).toMatch(/None of these machines.*archive.*sample-library machine --archive/)
        await archive(laptop)
        expect((await lab.cli(laptop, 'status')).out).not.toMatch(/None of these machines/)
    })

    it('a machine alone is not told that it has no archive', async () => {
        expect((await lab.cli(await lab.machine('studio'), 'status')).out).not.toContain('--archive')
    })
})

describe('what is noted of the other machines', () => {
    /** The laptop knows `bad`, whose history is refused, and then attic, from which it is to fetch. */
    async function withBad(...lines: readonly string[]) {
        const studio = await lab.machine('studio')
        const [bad, laptop, attic] = ['bad', 'laptop', 'attic'].map(name => lab.twin(studio, name))
        await lab.connect(laptop, bad)
        await front(laptop, attic, ...lines, 'exec $real "$@"')
        git(bad, 'update-ref', 'refs/heads/main', git(bad, '-c', 'user.name=x', '-c', 'user.email=x', 'commit-tree', 'main^{tree}',
            '-p', 'main', '-m', 'by hand'))
        await edit(attic, KICK, 'kick, louder')
        const incoming = path.join(laptop.data, 'incoming')
        const block = (): void => {
            fs.rmSync(incoming, {recursive: true, force: true})
            fs.mkdirSync(path.join(incoming, 'fetched'), {recursive: true})
            fs.chmodSync(path.join(incoming, 'fetched'), 0o500)
        }
        return {laptop, incoming, block}
    }

    notRoot('if a sync throws, no machine counts as synced, and what was found wrong is kept', async () => {
        const {laptop, incoming, block} = await withBad()
        block()
        await expect(lab.sync(laptop)).rejects.toThrow(incoming)
        fs.chmodSync(path.join(incoming, 'fetched'), 0o700)
        expect(await peersOf(laptop)).toMatchObject([
            {lastSync: null, problem: expect.stringContaining('Bad metadata')}, {lastSync: null, problem: null},
        ])
        const at = new Date('2026-03-05T10:00:00Z')
        await lab.sync(laptop, {}, {now: () => at})
        expect(await peersOf(laptop)).toMatchObject([
            {lastSync: at.toISOString(), problem: expect.stringContaining('Bad metadata')}, {lastSync: at.toISOString(), problem: null},
        ])
    })

    notRoot('the first error is the one that is thrown, also if the list cannot be saved after it', async () => {
        const list = path.join(machines.sshLab.home, 'list')
        const {laptop, incoming, block} = await withBad(
            `if [ "$2" = lacking ]; then f="$(cat '${list}')"; rm -f "$f"; mkdir -p "$f/x"; fi`)
        fs.writeFileSync(list, path.join(laptop.data, 'peers.json'))
        block()
        await expect(lab.sync(laptop)).rejects.toThrow(incoming)
        expect(fs.statSync(path.join(laptop.data, 'peers.json')).isDirectory()).toBe(true)
        fs.chmodSync(path.join(incoming, 'fetched'), 0o700)
    })

    it('during a sync, which can be killed, the list says what was true before it', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        const [list, copy, fails] = ['list-of', 'copy-of', 'fails-for'].map(name => path.join(machines.sshLab.home, `${name}-${laptop.name}`))
        fs.writeFileSync(list, path.join(laptop.data, 'peers.json'))
        await front(laptop, studio, `if [ "$2" = rsync-in ]; then cp "$(cat '${list}')" '${copy}'; fi`,
            `if [ -e '${fails}' ]; then echo broken >&2; exit 3; fi`, 'exec $real "$@"')
        fs.writeFileSync(fails, '')
        await lab.sync(laptop)
        fs.rmSync(fails)
        await add(laptop, 'Hats/closed.wav', 'closed')
        expectDone(await lab.sync(laptop))
        expect(JSON.parse(fs.readFileSync(copy, 'utf8')).peers).toMatchObject([{lastSync: null, problem: expect.stringContaining('broken')}])
        expect(await peersOf(laptop)).toMatchObject([{lastSync: expect.any(String), problem: null}])
    })

    it('what a machine has lost is unsent again, though nothing could be delivered', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        const fails = path.join(machines.sshLab.home, `lost-${laptop.name}`)
        await front(laptop, studio, `if [ -e '${fails}' ] && [ "$2" = lacking ]; then cut; fi`, 'exec $real "$@"')
        const backup = path.join(studio.root, 'backup')
        fs.cpSync(studio.data, backup, {recursive: true, preserveTimestamps: true})
        const change = await add(laptop, 'Hats/closed.wav', 'closed')
        expectDone(await lab.sync(laptop))
        expect(await sharingOf(laptop)).toMatchObject({unsent: 0, machines: [{delivered: change}]})
        fs.rmSync(studio.data, {recursive: true})
        fs.cpSync(backup, studio.data, {recursive: true, preserveTimestamps: true})
        fs.writeFileSync(fails, '')
        expect(outcomeOf(await lab.sync(laptop), studio)).toMatchObject({reached: true, delivered: false, problem: expect.any(String)})
        expect(await sharingOf(laptop)).toMatchObject({unsent: 1, machines: [{delivered: null, applied: false}]})
        fs.rmSync(fails)
        expectDone(await lab.sync(laptop))
        expect(await sharingOf(laptop)).toMatchObject({unsent: 0, machines: [{delivered: change}]})
    })
})

describe('what is told of the folder', () => {
    it('audio that arrives while the folder follows a merge is put in place', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        lose(studio, 'kick, louder')
        let steps = 0
        expectDone(await lab.sync(laptop, {}, {onStep: step => {
            if (step === 'projected' && ++steps === 1) {
                expect(laptop.read(KICK)).toBe('kick')
                put(laptop, ['kick, louder'])
            }
        }}))
        expect(steps).toBeGreaterThan(0)
        expect(laptop.read(KICK)).toBe('kick, louder')
    })

    it('audio that arrives after the last look at the folder is reported as missing', async () => {
        const studio = await lab.machine('studio')
        const laptop = lab.twin(studio, 'laptop')
        const audio = path.join(machines.sshLab.home, `late-${laptop.name}`)
        fs.mkdirSync(audio)
        await front(laptop, studio, `if [ "$2" = accept ]; then cp -R '${audio}/.' "$(cat '${audio}.to')"; fi`, 'exec $real "$@"')
        await edit(studio, KICK, 'kick, louder')
        put(laptop, ['kick, louder'])
        const store = path.join(laptop.data, 'store')
        fs.cpSync(store, audio, {recursive: true})
        fs.writeFileSync(`${audio}.to`, store)
        fs.chmodSync(audio, 0o755)
        ;[studio, laptop].forEach(machine => lose(machine, 'kick, louder'))
        // All else is there already, and cannot be written over.
        for (const text of Object.values(FILES)) {
            lose({...laptop, data: audio}, text)
        }
        fs.readdirSync(audio).filter(name => fs.readdirSync(path.join(audio, name)).every(file => fs.existsSync(path.join(store, name, file))))
            .forEach(name => fs.rmSync(path.join(audio, name), {recursive: true}))
        const report = await lab.sync(laptop)
        expect(laptop.isStored('kick, louder')).toBe(true)
        expect([laptop.read(KICK), report.missing]).toEqual(['kick', [KICK]])
        expectDone(await lab.sync(laptop))
        expect(laptop.read(KICK)).toBe('kick, louder')
    })

    notRoot('what the merge had to leave is told also if audio is put in place after it', async () => {
        const files = {...FILES, 'Deep/Inner/x.wav': 'x', 'Deep/y.wav': 'y'}
        const {studio, laptop} = await lab.pair(files)
        await doOn(studio, {kind: 'move', from: 'Deep/Inner/x.wav', to: 'x.wav'})
        await edit(studio, KICK, 'kick, louder')
        lose(studio, 'kick, louder')
        // Its folder cannot be removed, though it is empty then.
        const closed = path.join(laptop.folder, 'Deep')
        fs.chmodSync(closed, 0o555)
        try {
            let steps = 0
            const report = await lab.sync(laptop, {}, {onStep: step => {
                if (step === 'state-saved' && ++steps === 1) {
                    put(laptop, ['kick, louder'])
                }
            }})
            expect(steps).toBe(2)
            expect(laptop.read(KICK)).toBe('kick, louder')
            expect(report).toMatchObject({kept: ['Deep/Inner'], missing: []})
        } finally {
            fs.chmodSync(closed, 0o755)
        }
    })

    notRoot('late audio that cannot be placed is told by every sync, until it is placed', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        lose(studio, 'kick, louder')
        expect((await lab.cli(laptop, 'sync')).code).toBe(4)
        put(studio, ['kick, louder'])
        const closed = path.join(laptop.folder, 'Drums')
        fs.chmodSync(closed, 0o555)
        try {
            for (const time of ['first', 'second', 'third']) {
                const {code, out} = await lab.cli(laptop, 'sync')
                expect([time, code, out]).toEqual([time, 4, expect.stringMatching(/Left as they were in the folder[^]*Drums\/kick\.wav/)])
                expect(laptop.isStored('kick, louder')).toBe(true)
            }
        } finally {
            fs.chmodSync(closed, 0o755)
        }
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        expect(laptop.read(KICK)).toBe('kick, louder')
    })

    it('an edit that the owner makes just before late audio is placed is told by every sync, until it is recorded', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        lose(studio, 'kick, louder')
        let isEdited = false
        const report = await lab.sync(laptop, {}, {onStep: step => {
            if (step === 'state-saved' && !isEdited) {
                isEdited = true
                laptop.write(KICK, 'my own kick')
                put(laptop, ['kick, louder'])
            }
        }})
        expect([isEdited, report.kept]).toEqual([true, [KICK]])
        expect((await lab.sync(laptop)).kept).toEqual([KICK])
        // Also if the audio that belongs there is lost again.
        ;[studio, laptop].forEach(machine => lose(machine, 'kick, louder'))
        expect((await lab.sync(laptop)).kept).toEqual([KICK])
        expect(laptop.read(KICK)).toBe('my own kick')
        put(laptop, ['kick, louder'])
        await doOn(laptop, {kind: 'record'})
        expect((await lab.sync(laptop)).kept).toEqual([])
    })

    notRoot('a file that was deleted elsewhere and cannot be removed is told by every sync, until it is gone', async () => {
        const {studio, laptop} = await lab.pair()
        await doOn(studio, {kind: 'delete', path: KICK})
        const closed = path.join(laptop.folder, 'Drums')
        fs.chmodSync(closed, 0o555)
        try {
            for (const time of ['first', 'second']) {
                expect([time, (await lab.sync(laptop)).kept]).toEqual([time, [KICK]])
            }
        } finally {
            fs.chmodSync(closed, 0o755)
        }
        expect((await lab.sync(laptop)).kept).toEqual([])
        expect(laptop.has(KICK)).toBe(false)
    })

    it('what was kept before a merge that settles it is not told any more', async () => {
        const {studio, laptop} = await lab.pair()
        await edit(studio, KICK, 'kick, louder')
        laptop.write(KICK, 'my own kick')
        expect((await lab.sync(laptop)).kept).toEqual([KICK])
        await edit(studio, KICK, 'my own kick')
        expect((await lab.sync(laptop)).kept).toEqual([])
    })

    it('what was received and cannot be merged is told of though its machine is out of reach', async () => {
        const {studio, laptop} = await lab.pair()
        const empty = git(laptop, 'hash-object', '-t', 'tree', '-w', '/dev/null')
        git(laptop, 'update-ref', `refs/machines/${studio.id}`, git(laptop, '-c', 'user.name=x', '-c', 'user.email=x', 'commit-tree', empty,
            '-p', git(laptop, 'rev-list', '--max-parents=0', 'main'), '-m', 'by hand'))
        await changePeer(laptop, studio, {address: NOT_LISTENING})
        const head = await headOf(laptop)
        const {head: after, machines: outcomes} = await lab.sync(laptop)
        expect([after, outcomes]).toEqual([head, [expect.objectContaining({
            reached: false, problem: expect.stringMatching(/Connection refused[^]*cannot be merged/),
        })]])
        expect((await peersOf(laptop))[0].problem).toMatch(/Connection refused[^]*cannot be merged/)
    })
})
