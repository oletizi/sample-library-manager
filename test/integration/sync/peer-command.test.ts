/** `peer` as whoever can run it may call it, with any words and any input. */
import {execFileSync, spawnSync} from "node:child_process"
import {randomUUID} from "node:crypto"
import {runPeer} from "@/cli/peer-command"
import {MOST_CONTENTS, readContents} from "@/manager/sync/wire"
import {createLibraryLab, LibraryLab} from "../manager/library-lab"
import {hashOf} from "../manager/sample-folder"
import {journalOf, machineOf} from "../manager/twin-lab"
import {writeFileSync} from "node:fs"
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
    for (const words of [[], ['hello'], ['hello', asker, 'x'], ['lacking', asker, 'x'], ['accept', asker], ['nope', asker],
        ['toString', asker], ['--help']]) {
        expect(await peer(words)).toEqual({...failed('BAD_USAGE'), code: 2})
    }
})

test('an ID that is not one is refused by every verb, and nothing is changed', async () => {
    const before = refs()
    for (const id of ['', '../../heads/main', '-x', 'A'.repeat(36), `${asker}\n`, 'x y']) {
        for (const words of [['hello', id], ['lacking', id], ['accept', id, `refs/inbox/${id}/1-${randomUUID()}`]]) {
            expect(await peer(words)).toEqual(failed('PEER_FAILED', 'Not the ID of a machine'))
        }
    }
    expect(refs()).toBe(before)
})

test('its own ID is refused', async () => {
    const own = machineOf(lab)
    for (const words of [['hello', own], ['accept', own, `refs/inbox/${own}/1-${randomUUID()}`]]) {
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
        expect(await peer(['lacking', asker], bad)).toEqual(failed('PEER_FAILED', 'list'))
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
    expect(JSON.parse(hello.stdout)).toMatchObject({protocol: 1, machine: {id: machineOf(lab)}})
    const refused = run('accept', '--help', '--version')
    expect(refused).toMatchObject({status: 1})
    expect(JSON.parse(refused.stdout)).toMatchObject({error: {code: 'PEER_FAILED'}})
}, LAB_TIMEOUT)
