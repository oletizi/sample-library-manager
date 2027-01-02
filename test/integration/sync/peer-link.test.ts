import {spawnSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {setTimeout as sleep} from "node:timers/promises"
import {inboxRef} from "@/manager/journal/passing-refs"
import {withLock} from "@/manager/lock"
import {ManagerError} from "@/manager/errors"
import {markFor} from "@/manager/sync/store-mark"
import {createPeerLink, PeerLink} from "@/manager/sync/peer-link"
import {Content} from "@/manager/types"
import {carryOut, refusal, runner} from "../manager/library-lab"
import {journalOf} from "../manager/twin-lab"
import {hashOf} from "../manager/sample-folder"
import {compiledCli} from "./compiled-cli"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSshLab, NO_SUCH_HOST, NOT_KNOWN, NOT_LET_IN, NOT_LISTENING, OTHER_KEY} from "./ssh-lab"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare!'}
const contentOf = (text: string): Content => ({hash: hashOf(text), size: text.length})

let lab: MachineLab
let studio: LabMachine
let laptop: LabMachine
let link: PeerLink
beforeAll(async () => {
    lab = await createMachineLab()
    studio = await lab.machine('studio', FILES)
    laptop = lab.twin(studio, 'laptop')
    link = lab.link(laptop, studio)
}, LAB_TIMEOUT)
afterAll(async () => {
    await lab?.cleanUp()
})

/** What the laptop asks with when the address or the program is another one. */
function asking(changed: {address?: string; program?: string}, asker = laptop.id): PeerLink {
    return createPeerLink({...studio.peer, ...changed}, asker, {runner, ssh: lab.ssh})
}

/** A program that prints this and ends so. */
function answering(name: string, text: string, status = 0): PeerLink {
    const file = path.join(lab.sshLab.home, `${name}.txt`)
    fs.writeFileSync(file, text)
    return asking({program: lab.script(name, `cat '${file}'`, `exit ${status}`)})
}

function expectNamed(error: ManagerError, ...parts: readonly string[]): void {
    parts.forEach(part => expect(error.message).toContain(part))
}

/** No process has this among its words, after a moment in which one can still be ending. */
async function expectNoneOf(word: string): Promise<void> {
    const found = (): string => spawnSync('pgrep', ['-fl', word], {encoding: 'utf8'}).stdout
    for (const end = Date.now() + 5000; found() !== '' && Date.now() < end;) {
        await sleep(50)
    }
    expect(found()).toBe('')
}

describe('asking another machine', () => {
    it('hello tells who it is, its role, its head and its library', async () => {
        const journal = await studio.journal()
        const [head, library] = [await journal.head(), await journal.firstChange()]
        const hello = await link.hello()
        expect(hello).toEqual({
            protocol: 2, format: '3', library, head, received: null,
            machine: {id: studio.id, name: 'studio', archive: false},
            journal: journalOf(studio), inbox: expect.stringMatching(new RegExp(`^refs/inbox/${laptop.id}/\\d+-`)),
            freeBytes: expect.any(Number), sharesBlocks: expect.any(Boolean),
        })
        expect(hello.freeBytes).toBeGreaterThan(0)

        await (await studio.open()).setArchive(true)
        expect((await link.hello()).machine.archive).toBe(true)
        await (await studio.open()).setArchive(false)
    })

    it('a host whose key is not known is UNREACHABLE, and the message says to log in once with ssh to compare the key', async () => {
        const error = await refusal(asking({address: NOT_KNOWN}).hello())
        expect(error).toMatchObject({code: 'UNREACHABLE', details: expect.arrayContaining([expect.stringContaining('Host key verification failed')])})
        expectNamed(error, 'Log in once', `ssh ${NOT_KNOWN}`, 'ompare the key')
    })

    it('a host with another key than before is UNREACHABLE, and the message does not say to accept it', async () => {
        const error = await refusal(asking({address: OTHER_KEY}).hello())
        expect(error.code).toBe('UNREACHABLE')
        expectNamed(error, OTHER_KEY, 'not the one that it had before')
        expect(error.message).not.toContain('Log in once')
    })

    it('a refused connection and an unknown host are UNREACHABLE, with what ssh said', async () => {
        for (const [address, said] of [[NOT_LISTENING, 'Connection refused'], [NO_SUCH_HOST, 'Could not resolve hostname']]) {
            const error = await refusal(asking({address}).hello())
            expect(error).toMatchObject({code: 'UNREACHABLE', details: expect.arrayContaining([expect.stringContaining(said)])})
            expectNamed(error, address, said)
        }
    })

    it('a machine that does not take our key is UNREACHABLE, and the message says that no password can be typed', async () => {
        const error = await refusal(asking({address: NOT_LET_IN}).hello())
        expect(error.code).toBe('UNREACHABLE')
        expectNamed(error, NOT_LET_IN, 'password', 'key')
    })

    it('a machine without our program is PEER_FAILED: names the command that failed, and --program', async () => {
        const error = await refusal(asking({program: '/nowhere/sample-library'}).hello())
        expect(error.code).toBe('PEER_FAILED')
        expectNamed(error, 'studio', '/nowhere/sample-library peer hello', '--program')
    })

    it('a path with a space works in quotes, and without them the message says to put it in quotes', async () => {
        const dir = path.join(path.dirname(studio.peer.program), 'My Disk')
        fs.mkdirSync(dir)
        fs.copyFileSync(studio.peer.program, path.join(dir, 'run.sh'))
        for (const program of [`"${dir}/run.sh"`, `'${dir}/run.sh'`, `env A="b c" '${dir}'/run.sh`]) {
            expect(await asking({program}).hello()).toMatchObject({machine: {id: studio.id}})
        }
        const error = await refusal(asking({program: `${dir}/run.sh`}).hello())
        expect(error.code).toBe('PEER_FAILED')
        expectNamed(error, 'was not found on studio', 'path with spaces in quotes')
    })

    it('a program there that cannot find node is PEER_FAILED, and the message says what to give to --program', async () => {
        const main = await compiledCli()
        for (const program of [main, `node ${main}`]) {
            const error = await refusal(asking({program: `env PATH=/nowhere ${program}`}).hello())
            expect(error.code).toBe('PEER_FAILED')
            expectNamed(error, 'studio', 'Node', '--program "/', 'main.js')
        }
        // With a path that has a space, what is advised can be copied as it is.
        const error = await refusal(asking({program: "env PATH=/nowhere node '/srv/My Disk/main.js'"}).hello())
        expectNamed(error, `--program '/opt/node/bin/node "/srv/My Disk/main.js"'`)
    })

    it('knows how the shells say that there is no Node, and does not take a folder of that name for it', async () => {
        const failing = (said: string): Promise<ManagerError> =>
            refusal(asking({program: lab.script('no-node', `echo "${said}" >&2`, 'exit 127')}).hello())
        for (const said of ['zsh:1: command not found: node', 'bash: line 1: node: command not found', 'sh: 1: node: not found',
            'env: ‘node’: No such file or directory', 'bash: /opt/bin/node: No such file or directory', 'fish: Unknown command: node']) {
            expectNamed(await failing(said), 'do not find Node')
        }
        const other = await failing('bash: /opt/node/bin/sample-library: No such file or directory')
        expect(other.message).not.toContain('do not find Node')
        expectNamed(other, 'was not found on studio', '--program')
    })

    it('any other failure of the program there is PEER_FAILED, with the command and what it said', async () => {
        const error = await refusal(asking({program: lab.script('broken', "printf 'oh no\\r\\n\\n  it is broken \\n' >&2", 'exit 7')}).hello())
        expect(error).toMatchObject({code: 'PEER_FAILED', details: ['oh no', 'it is broken']})
        expectNamed(error, 'studio', 'broken peer hello', '7', 'it is broken', '--program')
    })

    it('a shell that prints a greeting is PEER_FAILED: says so and quotes its first line', async () => {
        const greeting = await createSshLab({greeting: 'Welcome to the studio!\nHave fun.'})
        try {
            const greeted = (program: string) =>
                createPeerLink({address: 'studio', program}, laptop.id, {runner, ssh: greeting.ssh})
            const error = await refusal(greeted(studio.peer.program).hello())
            expect(error.code).toBe('PEER_FAILED')
            expectNamed(error, 'studio', 'printed', '"Welcome to the studio!"')
            // Whatever else is wrong, that is told first where both can be seen.
            const alsoFailing = await refusal(greeted(studio.peer.program).accept('refs/heads/main'))
            expectNamed(alsoFailing, '"Welcome to the studio!"')
            expectNamed(await refusal(greeted('/nowhere/sample-library').hello()), '--program')
        } finally {
            await greeting.stop()
        }
    })

    it('a machine without a library there gives NO_LIBRARY, naming the machine', async () => {
        const main = await compiledCli()
        const program = lab.script('empty', `SAMPLE_LIBRARY_CONFIG=/nowhere/config.json exec '${process.execPath}' '${main}' "$@"`)
        const error = await refusal(asking({address: 'attic', program}).hello())
        expect(error.code).toBe('NO_LIBRARY')
        // It can also have been restored, and then it must not join.
        expectNamed(error, 'attic', '/nowhere/config.json', 'join one first or, if its library data was restored', 'sample-library init <')
    })

    it('another protocol or journal format says on which machine to update the program', async () => {
        const hello = await link.hello()
        const [there, here] = ['Update sample-library on studio', 'Update sample-library on this machine']
        for (const [changed, advice] of [
            [{protocol: 3}, here], [{protocol: 1}, there], [{format: '4'}, here], [{format: '2'}, there],
            // Whatever else a newer program says, this comes first.
            [{protocol: 3, more: true}, here],
        ] as const) {
            const error = await refusal(answering('other-version', JSON.stringify({...hello, ...changed})).hello())
            expect(error.code).toBe('PEER_FAILED')
            expectNamed(error, advice)
        }
    })

    it("our own ID there is refused: it is a copy of this machine's data, and has to join instead", async () => {
        const error = await refusal(asking({}, studio.id).hello())
        expect(error.code).toBe('PEER_FAILED')
        expectNamed(error, 'studio', 'copy', 'join')
    })

    it('lacking answers for 20,000 contents', async () => {
        const others = Array.from({length: 20_000}, (_, index) => contentOf(`other ${index}`))
        const {hash} = contentOf('snare!')
        const asked = [contentOf('kick'), ...others, contentOf('snare!'), {hash, size: 7}]
        expect(await link.lacking(asked)).toEqual([...others, {hash, size: 7}])
        expect(await link.lacking([contentOf('kick')])).toEqual([])
        expect(await link.lacking([])).toEqual([])
    })

    it('works with a library folder that has spaces, quotes and $ in its path', async () => {
        const journal = journalOf(studio)
        ;[' ', "'", '"', '$'].forEach(odd => expect(journal).toContain(odd))
        await carryOut(await studio.open(), {kind: 'move', from: 'Drums/kick.wav', to: 'Drums/bass.wav'})
        const [ours, theirs] = [await laptop.journal(), await studio.journal()]
        const before = await link.hello()
        expect(before.journal).toBe(journal)

        // To us, by a fetch.
        const source = {kind: 'ssh', address: studio.name, journal: before.journal, ssh: await link.ssh()} as const
        expect(await ours.receive(source, before.machine.id)).toBe(before.head)
        expect((await ours.received()).get(studio.id)).toBe(await theirs.head())

        // To them, by a push that their program then accepts.
        await carryOut(await laptop.open(), {kind: 'move', from: 'Drums/snare.wav', to: 'Drums/rim.wav'})
        const head = await ours.head()
        await ours.deliver(head, source, before.inbox)
        expect((await theirs.received()).size).toBe(0)
        await link.accept(before.inbox)
        expect((await theirs.received()).get(laptop.id)).toBe(head)
        expect(await link.hello()).toMatchObject({received: head, head: before.head})
    })

    it('an error of the other machine arrives with its code, message and details', async () => {
        const ref = inboxRef(laptop.id, new Date())
        const nothing = await refusal(link.accept(ref))
        expect(nothing).toMatchObject({code: 'NOT_FOUND', details: [ref]})
        expectNamed(nothing, 'studio', 'has delivered nothing')
        expect(await refusal(link.accept('refs/heads/main'))).toMatchObject({code: 'JOURNAL_REFUSED', details: ['refs/heads/main']})
    })

    it('an error of a kind that we do not know is PEER_FAILED, with what it says', async () => {
        const text = JSON.stringify({error: {code: 'OUT_OF_COFFEE', message: 'There is no coffee', details: ['a cup']}})
        const error = await refusal(answering('odd-error', text, 1).hello())
        expect(error).toMatchObject({code: 'PEER_FAILED', details: ['a cup']})
        expectNamed(error, 'studio', 'There is no coffee', 'OUT_OF_COFFEE')
    })

    it.each(['RECORDED_NOT_APPLIED', 'NEEDS_CONFIRMATION'])('%s of the other machine is no statement about this one', async code => {
        const text = JSON.stringify({error: {code, message: 'It is so', details: ['x']}})
        const error = await refusal(answering('their-own', text, 1).hello())
        expect(error).toMatchObject({code: 'PEER_FAILED', details: ['x']})
        expectNamed(error, 'On studio: It is so', code)
    })

    it('a program that never answers is UNREACHABLE once its time is over, and no ssh is left', async () => {
        const program = lab.script('hanging', 'exec sleep 6')
        const limits = {hello: 1000, lacking: 1500, accept: 2000, adopt: 2500, confirm: 3000}
        const hanging = createPeerLink({address: 'studio', program}, laptop.id, {runner, ssh: lab.ssh, limits})
        for (const [ask, time] of [
            [() => hanging.hello(), '1 s'], [() => hanging.lacking([contentOf('kick')]), '1.5 s'],
            [() => hanging.accept(inboxRef(laptop.id, new Date())), '2 s'], [() => hanging.adopt([contentOf('kick')]), '2.5 s'],
            [() => hanging.confirm([contentOf('kick')], markFor(laptop.id)), '3 s'],
        ] as const) {
            const error = await refusal(ask())
            expect(error.code).toBe('UNREACHABLE')
            expectNamed(error, 'studio did not answer', time)
            expect(error.message).not.toContain('was connected')
        }
        // Nor one that ssh has started itself to get there.
        const [, port = ''] = /^ *Port (\d{4,})$/m.exec(fs.readFileSync(lab.ssh[2], 'utf8')) ?? []
        const around = [...lab.ssh, '-o', `ProxyCommand=${lab.ssh.join(' ')} -W 127.0.0.1:${port} between`]
        const further = createPeerLink({address: 'studio', program}, laptop.id, {runner, ssh: around, limits})
        expect(await refusal(further.hello())).toMatchObject({code: 'UNREACHABLE', message: expect.stringContaining('did not answer')})
        await expectNoneOf(lab.ssh[2])
    })

    it('a program that ends well without taking the whole question is PEER_FAILED, and that is said', async () => {
        // More than ssh takes in before anyone reads it.
        const many = Array.from({length: 100_000}, (_, index) => contentOf(`other ${index}`))
        const error = await refusal(asking({program: lab.script('not-reading', 'exec 0<&-', 'sleep 1')}).lacking(many))
        expect(error.code).toBe('PEER_FAILED')
        expectNamed(error, 'studio', 'did not take the whole question')
        expect(error.message).not.toContain('exit code 0')
        // A short question is gone before that shows, but the answer tells how much of it arrived.
        const noInput = createPeerLink(studio.peer, laptop.id, {runner, ssh: [...lab.ssh, '-o', 'StdinNull=yes']})
        expectNamed(await refusal(noInput.lacking([contentOf('kick')])), 'studio', 'did not take the whole question')
        expectNamed(await refusal(noInput.confirm([contentOf('kick')], markFor(laptop.id))), 'studio', 'did not take the whole question')
    })

    it('where ssh says nothing, the message names the command that makes it speak', async () => {
        const quiet = createPeerLink({...studio.peer, address: NOT_KNOWN}, laptop.id,
            {runner, ssh: [...lab.ssh, '-o', 'LogLevel=QUIET']})
        const error = await refusal(quiet.hello())
        expect(error).toMatchObject({code: 'UNREACHABLE', details: []})
        expectNamed(error, `ssh -v ${NOT_KNOWN}`)
    })

    it('a RemoteCommand in the SSH config is named, and the network is not blamed', async () => {
        const link = createPeerLink(studio.peer, laptop.id, {runner, ssh: [...lab.ssh, '-o', 'RemoteCommand=uptime']})
        const error = await refusal(link.hello())
        expect(error.code).toBe('UNREACHABLE')
        expectNamed(error, 'RemoteCommand', 'studio', 'SSH config')
        expect(error.message).not.toContain('network')
    })

    it('an answer that is not just what we asked for is PEER_FAILED', async () => {
        const hello = await link.hello()
        const wrong = [
            '', 'null', '[]', '{}', '"hello"', '{"protocol":2', JSON.stringify({error: 'no'}),
            ...[
                {format: 2}, {library: 'x'}, {head: `${hello.head}\n`}, {received: 'main'}, {journal: 'journal'}, {journal: '/a\0b'},
                {inbox: 'refs/heads/main'}, {inbox: inboxRef(studio.id, new Date())}, {freeBytes: -1}, {freeBytes: '1'},
                {sharesBlocks: 1}, {machine: {...hello.machine, id: 'x'}}, {machine: {...hello.machine, id: laptop.id}},
                {machine: null}, {more: 1},
                ...['', 'a\nb', 'x'.repeat(100_000)].map(name => ({machine: {...hello.machine, name}})),
            ].map(changed => JSON.stringify({...hello, ...changed})),
        ]
        for (const text of wrong) {
            expect([text, (await refusal(answering('wrong', text).hello())).code]).toEqual([text, 'PEER_FAILED'])
        }
        const kick = contentOf('kick')
        const line = `${kick.hash} ${kick.size}`
        expect(await answering('right', JSON.stringify({asked: 1, lacking: [line]})).lacking([kick])).toEqual([kick])
        for (const value of [
            {}, {lacking: [line]}, {asked: 1, lacking: 'x'}, {asked: 1, lacking: [1]}, {asked: 1, lacking: [`${hashOf('x')} 1`]},
            {asked: 1, lacking: [], more: 1}, [line],
            // Something there read a part of what we asked, so what it does not name can still be lacking.
            {asked: 0, lacking: []},
        ]) {
            expect((await refusal(answering('wrong', JSON.stringify(value)).lacking([kick]))).code).toBe('PEER_FAILED')
        }
        const adoption = {asked: 1, held: [kick.hash], refused: [hashOf('x')]}
        expect(await answering('right', JSON.stringify(adoption)).adopt([kick])).toEqual({held: [kick.hash], refused: [hashOf('x')]})
        for (const value of [
            {}, {asked: 1, held: [kick.hash]}, {...adoption, asked: 0}, {...adoption, held: [hashOf('x')]}, {...adoption, held: kick.hash},
            {...adoption, held: [line]}, {...adoption, refused: ['x']}, {...adoption, more: 1},
        ]) {
            expect((await refusal(answering('wrong', JSON.stringify(value)).adopt([kick]))).code).toBe('PEER_FAILED')
        }
        for (const value of [null, {}, {accepted: 'refs/heads/main'}]) {
            const accepted = answering('wrong', JSON.stringify(value)).accept(inboxRef(laptop.id, new Date()))
            expect((await refusal(accepted)).code).toBe('PEER_FAILED')
        }
    })

    it('endless output is PEER_FAILED, on either stream, and is cut off', async () => {
        for (const [name, line] of [['endless', 'exec yes'], ['endless-errors', 'exec yes >&2']]) {
            const error = await refusal(asking({program: lab.script(name, line)}).hello())
            expect(error.code).toBe('PEER_FAILED')
            expectNamed(error, 'studio', 'far more')
            expect(error.details.join('').length).toBeLessThan(100_000)
        }
    })

    it('answers while the lock of the library and the sync lock are held there', async () => {
        await withLock(path.join(studio.data, 'lock'), 'testing', () =>
            withLock(path.join(studio.data, 'sync.lock'), 'testing', async () => {
                expect((await link.hello()).machine.id).toBe(studio.id)
                expect(await link.lacking([contentOf('kick')])).toEqual([])
                const [journal, {inbox}] = [await laptop.journal(), await link.hello()]
                await journal.deliver(await journal.head(), {address: 'studio', journal: journalOf(studio), ssh: await link.ssh()}, inbox)
                await link.accept(inbox)
            }))
    })

    it('refuses an address, a program or an ID of its own that cannot be used, before it connects', () => {
        for (const bad of [{address: '-oProxyCommand=x'}, {program: 'x; rm y'}, {program: '$(x)'}]) {
            expect(() => asking(bad)).toThrow(ManagerError)
        }
        expect(() => asking({}, "x'; y")).toThrow(ManagerError)
    })

    it('gives rsync and git the options that every connection has', async () => {
        const ssh = await link.ssh()
        expect(ssh.slice(0, lab.ssh.length)).toEqual(lab.ssh)
        for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=10', 'ServerAliveInterval=15',
            'ServerAliveCountMax=4', 'ClearAllForwardings=yes']) {
            expect(ssh[ssh.indexOf(option) - 1]).toBe('-o')
        }
        expect(ssh).toContain('-T')
    })
})

describe('a journal that cannot be shared', () => {
    it.each([
        ['shallow', 'shallow', (journal: string, head: string) => fs.writeFileSync(path.join(journal, 'shallow'), `${head}\n`)],
        ['grafted', 'grafts', (journal: string, head: string) => {
            fs.mkdirSync(path.join(journal, 'info'), {recursive: true})
            fs.writeFileSync(path.join(journal, 'info', 'grafts'), `${head}\n`)
        }],
        ['with a .git in it', '.git', (journal: string) => fs.mkdirSync(path.join(journal, '.git'))],
        ['not bare', 'bare', (journal: string) =>
            fs.appendFileSync(path.join(journal, 'config'), '\n[core]\n\tbare = false\n')],
    ])('hello refuses one that is %s, and names the cause', async (_, cause, spoil) => {
        const attic = lab.twin(studio, 'attic')
        spoil(journalOf(attic), await (await attic.journal()).head())
        const error = await refusal(lab.link(laptop, attic).hello())
        expect(error.code).toBe('JOURNAL_REFUSED')
        expectNamed(error, 'attic', cause)
    })
})
