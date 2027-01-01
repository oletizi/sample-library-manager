/** `peer` as whoever can run it may call it, with any words and any input. */
import {execFileSync, spawnSync} from "node:child_process"
import {randomUUID} from "node:crypto"
import {runPeer} from "@/cli/peer-command"
import {markFor} from "@/manager/sync/store-mark"
import {serverArguments} from "@/manager/sync/rsync"
import {MOST_CONTENTS, readContents} from "@/manager/sync/wire"
import {createLibraryLab, LibraryLab} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {journalOf, machineOf} from "../manager/twin-lab"
import {mkdirSync, writeFileSync} from "node:fs"
import path from "node:path"
import {compiledCli} from "./compiled-cli"
import {LAB_TIMEOUT} from "./machine-lab"

const asker = randomUUID()
let lab: LibraryLab
let config: string
beforeAll(async () => {
    lab = createLibraryLab()
    await lab.init({'kick.wav': 'kick'})
    config = path.join(lab.root, 'config.json')
    writeFileSync(config, JSON.stringify({version: 1, folder: lab.folder}))
})
afterAll(() => lab.cleanUp())

async function* chunks(parts: readonly (string | Buffer)[]): AsyncGenerator<Buffer> {
    for (const part of parts) {
        yield Buffer.from(part)
    }
}

async function peer(words: readonly string[], ...input: readonly string[]): Promise<{code: number; answer: unknown}> {
    const out: string[] = []
    const code = await runPeer(words, {
        input: chunks(input), out: line => out.push(line), err: () => undefined, env: {SAMPLE_LIBRARY_CONFIG: config}, cwd: lab.root,
    })
    expect(out).toHaveLength(1)
    return {code, answer: JSON.parse(out[0])}
}

const refs = (): string => execFileSync('git', [`--git-dir=${journalOf(lab)}`, 'for-each-ref'], {encoding: 'utf8'})
const failed = (code: string, message = '') =>
    ({code: 1, answer: {error: {code, message: expect.stringContaining(message), details: expect.any(Array)}}})

test('words that are too few, too many or unknown are refused', async () => {
    for (const words of [[], ['hello'], ['hello', asker, 'x'], ['lacking', asker, 'x'], ['accept', asker], ['nope', asker], ['adopt', asker, 'x'],
        ['confirm'], ['confirm', asker], ['confirm', asker, markFor(asker), 'x'], ['toString', asker], ['--help']]) {
        expect(await peer(words)).toEqual({...failed('BAD_USAGE'), code: 2})
    }
})

test('an ID that is not one is refused by every verb, and nothing is changed', async () => {
    const before = refs()
    for (const id of ['', '../../heads/main', '-x', 'A'.repeat(36), `${asker}\n`, 'x y']) {
        for (const words of [['hello', id], ['lacking', id], ['accept', id, `refs/inbox/${id}/1-${randomUUID()}`], ['adopt', id], ['confirm', id, markFor(asker)]]) {
            expect(await peer(words)).toEqual(failed('PEER_FAILED', 'Not the ID of a machine'))
        }
    }
    expect(refs()).toBe(before)
})

test('its own ID is refused', async () => {
    const own = machineOf(lab)
    for (const words of [['hello', own], ['accept', own, `refs/inbox/${own}/1-${randomUUID()}`], ['adopt', own], ['confirm', own, markFor(own)]]) {
        expect(await peer(words)).toEqual(failed('PEER_FAILED', 'copy'))
    }
})

test('a ref that is not in the inbox of the asker is refused, and stays', async () => {
    const before = refs()
    for (const ref of ['refs/heads/main', '--all', `refs/inbox/${randomUUID()}/1-${randomUUID()}`, `refs/inbox/${asker}/../../heads/main`]) {
        expect(await peer(['accept', asker, ref])).toEqual(failed('JOURNAL_REFUSED'))
    }
    expect(refs()).toBe(before)
})

test('the list of contents is read whatever its pieces are, and anything odd in it is refused', async () => {
    const [kick, other] = [hashOf('kick'), hashOf('other')]
    const list = `${kick} 4\n${other} 5\n`
    expect(await peer(['lacking', asker], list.slice(0, 30), list.slice(30, 67), list.slice(67)))
        .toEqual({code: 0, answer: {asked: 2, lacking: [`${other} 5`]}})
    expect(await peer(['lacking', asker])).toEqual({code: 0, answer: {asked: 0, lacking: []}})
    for (const bad of [`${kick} 4`, `${kick}\n`, `${kick} 04\n`, `${kick} -1\n`, `${kick} 99999999999999999999\n`, '\n',
        `${kick.toUpperCase()} 4\n`, `../../${kick.slice(6)} 4\n`, 'x'.repeat(500)]) {
        for (const words of [['lacking', asker], ['confirm', asker, markFor(asker)]]) {
            expect(await peer(words, bad)).toEqual(failed('PEER_FAILED', 'list'))
        }
    }
})

test('adopt takes in what the asker has delivered, and holds of what is expected only what it has read', async () => {
    const [kick, sent, other] = ['kick', 'sent', 'other'].map(text => `${hashOf(text)} ${text.length}\n`)
    const folder = path.join(lab.data, 'incoming', 'delivered', asker, hashOf('sent').slice(0, 2))
    mkdirSync(folder, {recursive: true})
    writeFileSync(path.join(folder, hashOf('sent')), 'sent')
    expect(await peer(['adopt', randomUUID()], sent)).toEqual({code: 0, answer: {asked: 1, held: [], refused: []}})
    expect(await peer(['adopt', asker], other, kick, sent))
        .toEqual({code: 0, answer: {asked: 3, held: [hashOf('kick'), hashOf('sent')], refused: []}})
    expect(lab.isStored('sent')).toBe(true)
    expect(await peer(['adopt', asker], 'x\n')).toEqual(failed('PEER_FAILED', 'list'))
})

test('confirm tells what it has read, each once, and who it is; another size is not confirmed', async () => {
    const machine = {id: machineOf(lab), name: 'studio', archive: false}
    const [kick, other] = [hashOf('kick'), hashOf('other')]
    expect(await peer(['confirm', asker, markFor(asker)], `${kick} 4\n${other} 5\n${kick} 4\n`))
        .toEqual({code: 0, answer: {asked: 3, machine, sharesStore: false, sound: [kick]}})
    expect(await peer(['confirm', asker, markFor(asker)], `${kick} 5\n`)).toEqual({code: 0, answer: {asked: 1, machine, sharesStore: false, sound: []}})
    expect(await peer(['confirm', asker, markFor(asker)], `${kick} 4\n${kick} 5\n`)).toEqual({code: 0, answer: {asked: 2, machine, sharesStore: false, sound: []}})
    expect(await peer(['confirm', asker, markFor(asker)])).toEqual({code: 0, answer: {asked: 0, machine, sharesStore: false, sound: []}})
})

/** What each rsync gives to the other side for our commands. */
const OUT = ['--server', '--sender', '-trRe.iLsfxCIvu', '--timeout=60', '--files-from=-', '--from0', '.', './']
const APPLE_IN = ['--server', '-r', '-t', '--ignore-existing', '--relative', '--dirs', '.', './']

test('rsync is started with the words of our own commands, and with no others', () => {
    expect(serverArguments('rsync-out', OUT).slice(-OUT.length)).toEqual(OUT)
    expect(serverArguments('rsync-in', APPLE_IN)).toEqual(['--timeout=120', ...APPLE_IN])
    const changed = (words: readonly string[], index: number, ...put: readonly string[]): string[] =>
        [...words.slice(0, index), ...put, ...words.slice(index + 1)]
    for (const words of [
        // Another direction, another folder, more than one.
        OUT.filter(word => word !== '--sender'), changed(OUT, 7, '/etc/'), changed(OUT, 7, '../'), changed(OUT, 6, '.', '../journal'),
        OUT.slice(1), [], ['.', './'], ['--server', '--sender'], ['--daemon', '--config=/tmp/x', '.', './'],
        // Options that remove, follow links, write or run something.
        ...['--remove-source-files', '--delete', '-L', '-trLRe.iLsfxCIvu', '--copy-links', '-K', '--log-file=/tmp/x', '--files-from=/etc/passwd',
            '--temp-dir=/tmp', '--backup-dir=/tmp', '--write-batch=/tmp/x', '--exclude-from=/etc/passwd', '--include=*', '--timeout=x', '--timeout=0', '--timeout=00', '-s', '-l',
            '-e', 'e.x', '--rsh=x', '-tre.i\n', ''].map(word => changed(OUT, 3, word)),
    ]) {
        expect(() => serverArguments('rsync-out', words)).toThrow(expect.objectContaining({code: 'PEER_FAILED'}))
    }
    for (const words of [OUT, [...APPLE_IN.slice(0, -1), '/etc/'], changed(APPLE_IN, 1, '--files-from=-'), changed(APPLE_IN, 1, '--link-dest=/tmp')]) {
        expect(() => serverArguments('rsync-in', words)).toThrow(expect.objectContaining({code: 'PEER_FAILED'}))
    }
})

test('the rsync verbs print an error where rsync prints its own, and nothing as output', async () => {
    const own = machineOf(lab)
    for (const [words, message] of [
        [['rsync-out'], 'Not the ID'], [['rsync-in', '../x', ...APPLE_IN], 'Not the ID'], [['rsync-in', own, ...APPLE_IN], 'copy'],
        [['rsync-out', asker, '--daemon'], 'Not how rsync is started'],
    ] as const) {
        const [out, err]: string[][] = [[], []]
        const code = await runPeer(words, {
            input: chunks([]), out: line => out.push(line), err: line => err.push(line), env: {SAMPLE_LIBRARY_CONFIG: config}, cwd: lab.root,
        })
        expect([code, out, err.length]).toEqual([1, [], 1])
        expect(JSON.parse(err[0])).toMatchObject({error: {code: 'PEER_FAILED', message: expect.stringContaining(message)}})
    }
})

test('a list of contents that does not end is refused', async () => {
    let sent = 0
    async function* endless(): AsyncGenerator<Buffer> {
        for (; ; sent++) {
            yield Buffer.from(`${hashOf('kick')} 4\n`.repeat(10))
        }
    }

    await expect(readContents(endless(), 100)).rejects.toMatchObject({code: 'PEER_FAILED', message: expect.stringContaining('100')})
    expect(sent).toBeLessThanOrEqual(10)
    expect(await readContents(chunks([`${hashOf('kick')} 4\n`.repeat(100)]), 100)).toHaveLength(100)
    expect(MOST_CONTENTS).toBeGreaterThanOrEqual(10 * 260_000)
})

test('the built program prints one JSON value, reads no options, and needs no input to end', async () => {
    const main = await compiledCli()
    const run = (...words: string[]) => spawnSync(process.execPath, [main, 'peer', ...words],
        {env: {...process.env, SAMPLE_LIBRARY_CONFIG: config}, encoding: 'utf8', input: ''})
    const hello = run('hello', asker)
    expect(hello).toMatchObject({status: 0, stderr: ''})
    expect(JSON.parse(hello.stdout)).toMatchObject({protocol: 2, machine: {id: machineOf(lab)}})
    const refused = run('accept', '--help', '--version')
    expect(refused).toMatchObject({status: 1})
    expect(JSON.parse(refused.stdout)).toMatchObject({error: {code: 'PEER_FAILED'}})
}, LAB_TIMEOUT)
