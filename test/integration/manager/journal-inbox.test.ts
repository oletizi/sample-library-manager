/** Histories that other machines deliver, or that come over SSH, and the refs that hold them meanwhile. */
import {randomUUID} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {createJournalFrom, openJournal} from "@/manager/journal/git-journal"
import {HistorySource} from "@/manager/journal/history-source"
import {inboxRef} from "@/manager/journal/passing-refs"
import {mergeHistory} from "@/manager/merge/history-merger"
import {CommandRunner} from "@/manager/process"
import {journalFile, serializeRecord} from "@/manager/record"
import {SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, NONE, runner, Station} from "./journal-lab"
import {MALFORMED} from "./malformed"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const T = 'bbbbbbbb-0000-4000-8000-000000000002'
const U = 'cccccccc-0000-4000-8000-000000000003'

function sample(id: SampleId, name: string, digit = '1'): SampleRecord {
    return {id, path: name, content: {hash: digit.repeat(64), size: 10}, deleted: false}
}

let lab: JournalLab
let ours: Station
let theirs: Station
let a: Station
let b: Station

beforeAll(async () => {
    lab = await createJournalLab()
    const base = await lab.station('base')
    await base.change(sample(S, 's.wav'));
    [ours, theirs] = [await lab.station('ours', base), await lab.station('theirs', base)]
    await ours.change(sample(U, 'u.wav'))
    await theirs.change(sample(T, 't.wav'))
})

beforeEach(async () => {
    [a, b] = await Promise.all([lab.station('a', ours), lab.station('b', theirs)])
})

afterAll(() => lab.cleanUp())

const accept = (ref: string) => a.journal.accept(ref, b.machine.id)
const ssh = (journal: string, address = 'other'): HistorySource & {kind: 'ssh'} =>
    ({kind: 'ssh', address, journal, ssh: lab.ssh.words})

const commitMalformed = MALFORMED['an author without an address']

describe('the inbox', () => {
    it('accept checks what is in the inbox, keeps it as refs/machines/<id>, and empties the inbox', async () => {
        const [mine, head] = [await a.journal.head(), await b.journal.head()]
        const ref = await b.deliver(a)
        expect(await a.refs()).toBe(`refs/heads/main ${mine}\n${ref} ${head}`)
        expect(await a.journal.received()).toEqual(new Map())
        expect(await accept(ref)).toBe(head)
        expect(await a.refs()).toBe(`refs/heads/main ${mine}\nrefs/machines/${b.machine.id} ${head}`)
        expect(await a.journal.received()).toEqual(new Map([[b.machine.id, head]]))
        expect(await a.pull(b)).toMatchObject({result: 'merged'})
    })

    it('refuses an inbox ref that belongs to another machine than the one named', async () => {
        const c = await lab.station('c', theirs)
        const ref = await b.deliver(a)
        const before = await a.refs()
        await expect(a.journal.accept(ref, c.machine.id)).rejects.toMatchObject({code: 'JOURNAL_REFUSED', details: [ref]})
        expect(await a.refs()).toBe(before)
    })

    it.each(['refs/heads/main', 'refs/machines/x', '', '-d', 'refs/inbox/<id>', 'refs/inbox/<id>/', 'refs/inbox/<id>/x',
        `refs/inbox/<id>/../../heads/main`, `refs/inbox/<id>/1-${T}/x`, `refs/inbox/<id>/1-${T}\n`, `refs/inbox/<id>x/1-${T}`])(
        'refuses %j, which is no place to deliver to, and leaves it', async pattern => {
            const ref = pattern.replace('<id>', b.machine.id)
            const before = await a.refs()
            await expect(accept(ref)).rejects.toMatchObject({code: 'JOURNAL_REFUSED', details: [ref]})
            expect(await a.refs()).toBe(before)
        })

    it('refuses an ID that is not one, and our own, and says if nothing was delivered', async () => {
        for (const id of ['', '..', '*', 'a/b', 'B', '-b', 'x'.repeat(65)]) {
            expect(() => inboxRef(id, new Date())).toThrow('Not the ID of a machine')
            await expect(a.journal.accept(`refs/inbox/${id}/1-${T}`, id))
                .rejects.toMatchObject({code: 'JOURNAL_REFUSED', details: [id]})
        }
        await expect(a.journal.accept(inboxRef(a.machine.id, new Date()), a.machine.id))
            .rejects.toMatchObject({code: 'JOURNAL_REFUSED', details: [a.machine.id]})
        const ref = inboxRef(b.machine.id, new Date())
        await expect(accept(ref)).rejects.toMatchObject({code: 'NOT_FOUND', details: [ref]})
    })

    it('nothing in the inbox counts as known: a merge with it is NOT_FOUND', async () => {
        const head = await b.journal.head()
        const ref = await b.deliver(a)
        const mine = await a.journal.head()
        const refused = {code: 'NOT_FOUND'}
        await expect(mergeHistory(a.journal, head, a.meta('merge'))).rejects.toMatchObject(refused)
        await expect(a.journal.commit(mine, a.meta('merge'), {records: [], conflicts: NONE}, head)).rejects.toMatchObject(refused)
        await expect(a.journal.contains(mine, head)).rejects.toMatchObject(refused)
        await accept(ref)
        expect(await mergeHistory(a.journal, head, a.meta('merge'))).toMatchObject({result: 'merged'})
    })

    describe.each(Object.entries(MALFORMED))('%s', (_, commit) => {
        it('is refused however it comes, and our journal stays without problems', async () => {
            const mine = await a.journal.head()
            await commit(b)
            const ref = inboxRef(b.machine.id, new Date())
            // The other machine did not have git look at the objects.
            await b.git(['push', '--quiet', a.dir, `main:${ref}`])
            const refused = {code: 'JOURNAL_REFUSED', message: expect.stringContaining('cannot be read')}
            await expect(accept(ref)).rejects.toMatchObject(refused)
            // Git has them now, so a fetch would not look at them again.
            await expect(a.receive(b)).rejects.toMatchObject(refused)
            await expect(a.receiveOverSsh(b)).rejects.toMatchObject(refused)
            await expect(b.deliver(a).then(accept)).rejects.toMatchObject({name: 'ManagerError'})
            expect(await a.refs()).toBe(`refs/heads/main ${mine}`)
            expect(await a.journal.problems()).toEqual([])
            await a.change(sample(U, 'later.wav'))
            expect(await a.journal.problems()).toEqual([])
            // Its own journal does have it.
            expect(await b.journal.problems()).not.toEqual([])
        })

        it('is refused when a journal is made from it', async () => {
            await commit(b)
            const dir = path.join(lab.root, `refused-${randomUUID()}`)
            await expect(createJournalFrom(runner, dir, {id: randomUUID(), name: 'new'}, () => new Date(), ssh(b.dir)))
                .rejects.toMatchObject({code: 'JOURNAL_REFUSED'})
        })
    })

    it('a kill between keeping a history and emptying the inbox does no harm', async () => {
        const [head, ref] = [await b.journal.head(), await b.deliver(a)]
        let isKept = false
        const killed: CommandRunner = {
            async run(command, args, options) {
                if (isKept) {
                    throw new Error('killed')
                }
                const out = await runner.run(command, args, options)
                isKept = args.includes('update-ref') && args.includes('--stdin')
                return out
            },
        }
        const journal = await openJournal(killed, a.dir, a.machine, () => a.clock.now)
        await journal.accept(ref, b.machine.id)
        expect(isKept).toBe(true)
        expect(await a.journal.received()).toEqual(new Map([[b.machine.id, head]]))
        expect(await a.git(['rev-parse', ref])).toBe(head)
        expect(await a.journal.problems()).toEqual([])

        // Asked again, it is accepted again; if not, it is swept.
        const again = await b.deliver(a)
        expect(await accept(ref)).toBe(head)
        a.clock.now = new Date(a.clock.now.getTime() + 25 * 60 * 60 * 1000)
        await a.receive(b)
        expect(await a.git(['for-each-ref', 'refs/inbox', 'refs/tmp'])).toBe('')
        expect(again).not.toBe(ref)
        expect(await a.journal.received()).toEqual(new Map([[b.machine.id, head]]))
    })

    it.each([[false], [true]])('two deliveries from one machine at once end with the newer one, if that is first: %s', async first => {
        const older = await b.deliver(a)
        const oldHead = await b.journal.head()
        const head = await b.change(sample(T, 'newer.wav'))
        const newer = await b.deliver(a)
        const [slow, quick] = first ? [older, newer] : [newer, older]
        // The quick one is accepted while the other is being checked.
        let started = false
        const pausing: CommandRunner = {
            async run(command, args, options) {
                if (!started && args.includes('pack-objects')) {
                    started = true
                    await accept(quick)
                }
                return runner.run(command, args, options)
            },
        }
        const journal = await openJournal(pausing, a.dir, a.machine, () => new Date())
        expect(await journal.accept(slow, b.machine.id)).toBe(first ? oldHead : head)
        expect(started).toBe(true)
        expect(await a.journal.received()).toEqual(new Map([[b.machine.id, head]]))
        expect(await a.git(['for-each-ref', 'refs/inbox', 'refs/tmp'])).toBe('')
    })

    it('one of two deliveries at once that lacks the other one\'s changes is refused', async () => {
        const start = await b.git(['rev-parse', 'main~1'])
        const one = await b.deliver(a)
        const head = await b.journal.head()
        await b.git(['update-ref', 'refs/heads/main', start])
        await b.change(sample(T, 'other.wav'))
        const two = await b.deliver(a)
        let started = false
        const pausing: CommandRunner = {
            async run(command, args, options) {
                if (!started && args.includes('pack-objects')) {
                    started = true
                    await accept(one)
                }
                return runner.run(command, args, options)
            },
        }
        const journal = await openJournal(pausing, a.dir, a.machine, () => new Date())
        await expect(journal.accept(two, b.machine.id)).rejects.toMatchObject(
            {code: 'JOURNAL_REFUSED', message: expect.stringContaining('restored from a backup')})
        expect(await a.journal.received()).toEqual(new Map([[b.machine.id, head]]))
    })
})

describe('deliver', () => {
    it('pushes exactly the given change, and only to a new ref of our own in the inbox', async () => {
        const head = await b.journal.head()
        await b.change(sample(T, 'later.wav'))
        const to = {address: 'other', journal: a.dir, ssh: lab.ssh.words}
        const ref = inboxRef(b.machine.id, new Date())
        await b.journal.deliver(head, to, ref)
        const before = await a.refs()
        expect(before).toContain(`${ref} ${head}`)
        for (const other of ['refs/heads/main', `+${ref}`, `${ref}:refs/heads/main`, `refs/machines/${b.machine.id}`,
            inboxRef(a.machine.id, new Date())]) {
            await expect(b.journal.deliver(head, to, other)).rejects.toMatchObject({code: 'PEER_FAILED', details: [other]})
        }
        for (const change of ['main', '', `+${head}`, await a.journal.head()]) {
            await expect(b.journal.deliver(change, to, inboxRef(b.machine.id, new Date()))).rejects.toMatchObject({code: 'NOT_FOUND'})
        }
        expect(await a.refs()).toBe(before)
    })

    it('never replaces what is there by something that does not contain it', async () => {
        const ref = await b.deliver(a)
        const before = await a.refs()
        const to = {address: 'other', journal: a.dir, ssh: lab.ssh.words}
        await expect(b.journal.deliver(await b.git(['rev-parse', 'main~1']), to, ref)).rejects.toMatchObject({code: 'COMMAND_FAILED'})
        expect(await a.refs()).toBe(before)
    })

    it('has git there check the objects, and run no hook and none of the owner\'s settings', async () => {
        const marker = path.join(lab.root, 'delivered-marker')
        fs.mkdirSync(path.join(a.dir, 'hooks'), {recursive: true})
        for (const hook of ['pre-receive', 'update', 'post-receive', 'post-update', 'reference-transaction']) {
            fs.writeFileSync(path.join(a.dir, 'hooks', hook), `#!/bin/sh\ntouch '${marker}'\n`, {mode: 0o755})
        }
        const calls = lab.ssh.calls().length
        await accept(await b.deliver(a))
        expect(fs.existsSync(marker)).toBe(false)
        const [call] = lab.ssh.calls().slice(calls)
        expect(call[call.length - 1]).toBe('env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null '
            + `-c receive.fsckObjects=true -c receive.autogc=false receive-pack '${a.dir}'`)
        const before = await a.refs()
        await commitMalformed(b)
        await expect(b.deliver(a)).rejects.toMatchObject({code: 'COMMAND_FAILED', details: [expect.stringContaining('fsck error')]})
        expect(await a.refs()).toBe(before)
    })
})

describe('over SSH', () => {
    it('fetches and delivers with any folder name, and gives ssh only its options, the address and one command', async () => {
        const odd = path.join(lab.root, 'a b\'c "$HOME" $(touch marker) `x`;*')
        fs.cpSync(b.dir, odd, {recursive: true})
        const calls = lab.ssh.calls().length
        const head = await b.journal.head()
        expect(await a.journal.receive(ssh(odd, 'me@other'), b.machine.id)).toBe(head)
        const quoted = `'${odd.replace(/'/g, `'\\''`)}'`
        expect(lab.ssh.calls().slice(calls)).toEqual([['-o', 'SendEnv=GIT_PROTOCOL', 'me@other',
            `env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null upload-pack ${quoted}`]])
        const ref = inboxRef(a.machine.id, new Date())
        await a.journal.deliver(await a.journal.head(), ssh(odd), ref)
        expect(await b.git([`--git-dir=${odd}`, 'rev-parse', ref])).toBe(await a.journal.head())
        expect(fs.existsSync('marker')).toBe(false)
        // Two slashes would make the address a protocol and the folder a host.
        expect(await a.journal.receive(ssh(`/${b.dir}`, 'ssh'), b.machine.id)).toBe(head)
        expect(lab.ssh.calls().slice(-1)[0].slice(-2, -1)).toEqual(['ssh'])
    })

    it('refuses an address or a folder that could be something else, without running ssh', async () => {
        const calls = lab.ssh.calls().length
        const before = await a.refs()
        const [head, ref] = [await a.journal.head(), inboxRef(a.machine.id, new Date())]
        for (const [address, journal] of [['-oProxyCommand=x', b.dir], ['me@-x', b.dir], ['', b.dir], ['ext::sh', b.dir],
            ['other', ''], ['other', 'journal'], ['other', '-x'], ['other', '~/journal'], ['other', '/a\0b']]) {
            const refused = {code: 'PEER_FAILED'}
            await expect(a.journal.receive(ssh(journal, address), b.machine.id)).rejects.toMatchObject(refused)
            await expect(a.journal.deliver(head, ssh(journal, address), ref)).rejects.toMatchObject(refused)
        }
        expect(lab.ssh.calls()).toHaveLength(calls)
        expect(await a.refs()).toBe(before)
    })

    it('a failure of ssh is no fault of the history, and leaves nothing', async () => {
        const before = await a.refs()
        const failing: HistorySource = {...ssh(b.dir), ssh: ['sh', '-c', 'echo no route >&2; exit 255']}
        await expect(a.journal.receive(failing, b.machine.id))
            .rejects.toMatchObject({code: 'COMMAND_FAILED', details: [expect.stringContaining('no route')]})
        expect(await a.refs()).toBe(before)
    })

    it('takes no history that was cut off', async () => {
        fs.writeFileSync(path.join(b.dir, 'shallow'), `${await b.journal.head()}\n`)
        const before = await a.refs()
        await expect(a.receiveOverSsh(b)).rejects.toMatchObject({name: 'ManagerError'})
        await expect(b.deliver(a)).rejects.toMatchObject({name: 'ManagerError'})
        expect(await a.refs()).toBe(before)
        expect(fs.existsSync(path.join(a.dir, 'shallow'))).toBe(false)
    })
})

describe('a journal made from another one', () => {
    const machine = {id: randomUUID(), name: 'new'}
    let count = 0
    const make = (source: HistorySource) =>
        createJournalFrom(runner, path.join(lab.root, `made-${count++}`), machine, () => new Date(), source)

    it('has its head, all its checks, and no change of its own', async () => {
        for (const source of [ssh(b.dir), {kind: 'folder', folder: b.dir} as const]) {
            const {journal, head} = await make(source)
            expect(head).toBe(await b.journal.head())
            expect(await journal.head()).toBe(head)
            expect(await journal.changes()).toEqual(await b.journal.changes())
            expect(await journal.records()).toEqual(await b.journal.records())
            expect(await journal.firstChange()).toBe(await a.journal.firstChange())
            expect(await journal.received()).toEqual(new Map())
            expect(await journal.problems()).toEqual([])
            const dir = path.join(lab.root, `made-${count - 1}`)
            expect(await b.git([`--git-dir=${dir}`, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main')
            const settings = (from: string) => b.git([`--git-dir=${from}`, 'config', '--local', '--list'])
            expect(await settings(dir)).toContain('core.fsync=committed,reference\ncore.fsyncmethod=fsync')
        }
    })

    it('is refused if anything in the history is wrong, down to its first change', async () => {
        const head = await b.journal.head()
        const reset = () => b.git(['update-ref', 'refs/heads/main', head])
        const refused = (details: unknown) => expect(make(ssh(b.dir))).rejects.toMatchObject({code: 'JOURNAL_REFUSED', details})
        await b.commitRaw({[journalFile(T)]: 'nonsense\n'})
        await b.commitRaw({[journalFile(T)]: serializeRecord(sample(T, 't.wav'))})
        await refused([T])
        await reset()
        await commitMalformed(b)
        await refused(expect.anything())
        await b.git(['update-ref', '-d', 'refs/heads/main'])
        await refused(expect.anything())
        await reset()

        const who = ['-c', 'user.name=x', '-c', 'user.email=x@machine.invalid']
        const first = async (tree: string, kind: 'init' | 'edit') =>
            b.git([...who, 'commit-tree', tree, '-m', JSON.stringify(b.meta(kind))])
        const start = await b.git(['rev-parse', `${await b.journal.firstChange()}^{tree}`])
        // One with a record, one of another kind, and a second one beside ours.
        for (const root of [await first(`${head}^{tree}`, 'init'), await first(start, 'edit')]) {
            await b.git(['update-ref', 'refs/heads/main', root])
            await refused([root])
        }
        await reset()
        await b.commitRaw({}, {mergedWith: await first(start, 'init')})
        await refused([`other:${b.dir}`])
    })

    it('is not made in a folder that has something in it', async () => {
        await expect(createJournalFrom(runner, a.dir, machine, () => new Date(), ssh(b.dir)))
            .rejects.toMatchObject({code: 'ALREADY_EXISTS'})
    })
})

it('sweeps temporary and inbox refs older than a day, and leaves younger ones', async () => {
    const now = Math.floor(a.clock.now.getTime() / 1000)
    const [day, head] = [24 * 60 * 60, await a.journal.head()]
    const named = (seconds: number) => `${seconds}-${randomUUID()}`
    const inbox = `refs/inbox/${b.machine.id}`
    const young = [`refs/tmp/${named(now - day + 60)}`, `${inbox}/${named(now - day + 60)}`,
        // Made before the clock was set back, so perhaps just now.
        `refs/tmp/${named(now + 2 * day)}`]
    const old = [`refs/tmp/${named(now - day - 60)}`, `${inbox}/${named(now - day - 60)}`,
        // Without a time, from an earlier version. The second one looks as if it had one.
        `refs/tmp/${randomUUID()}`, 'refs/tmp/99999999-0000-4000-8000-000000000001', `${inbox}/odd`]
    const make = (refs: readonly string[]) => a.git(['update-ref', '--stdin'], refs.map(ref => `create ${ref} ${head}\n`).join(''))
    const left = async () => (await a.git(['for-each-ref', '--format=%(refname)', 'refs/tmp', 'refs/inbox'])).split('\n').sort()

    await make([...young, ...old])
    await a.receive(b)
    expect(await left()).toEqual([...young].sort())

    await make(old)
    // What is asked for is in use, however long the machine slept since it was delivered.
    const ref = `${inbox}/${named(now - 3 * day)}`
    await b.git(['push', '--quiet', a.dir, `main:${ref}`])
    expect(await accept(ref)).toBe(await b.journal.head())
    expect(await left()).toEqual([...young].sort())
})
