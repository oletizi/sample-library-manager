import {spawnSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {DEFAULT_LIMITS, fetchAudio, sendAudio, toBatches} from "@/manager/sync/audio-transfer"
import {PeerLink} from "@/manager/sync/peer-link"
import {SyncProgress} from "@/manager/sync/types"
import {refusal} from "../manager/library-lab"
import {
    below, contentOf, depsOf, findRsyncs, incomingOf, overwrite, put, runningRsync, storedAt, texts, timesAsked, withProgram,
} from "./audio-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {NOT_LISTENING} from "./ssh-lab"

const rsyncs = findRsyncs()
const {apple, three} = rsyncs
const pairings = apple !== null && three !== null ? [apple, three].flatMap(here => [apple, three].map(there => [here, there])) : []

let lab: MachineLab
/** The machine that connects, and the one that it asks. Each test has audio of its own. */
let laptop: LabMachine
let studio: LabMachine
let link: PeerLink
beforeAll(async () => {
    lab = await createMachineLab()
    studio = await lab.machine('studio', {'a.wav': 'a'})
    laptop = lab.twin(studio, 'laptop')
    link = lab.link(laptop, studio)
}, LAB_TIMEOUT)
afterAll(async () => {
    await lab?.cleanUp()
})

const limits = {files: 10, bytes: DEFAULT_LIMITS.bytes, idleS: DEFAULT_LIMITS.idleS}
const NOTHING_WRONG = {problem: null}

function expectStored(machine: LabMachine, contents: readonly string[]): void {
    for (const text of contents) {
        expect(fs.readFileSync(storedAt(machine, text), 'utf8')).toBe(text)
        expect(fs.statSync(storedAt(machine, text)).mode & 0o777).toBe(0o444)
    }
}

const isStored = (machine: LabMachine, text: string): boolean => fs.existsSync(storedAt(machine, text))

/** Has the machine note, for each delivery, how many files came. */
function counting(name: string, ...before: readonly string[]): {link: PeerLink; sent: () => number[]} {
    const log = path.join(lab.sshLab.home, `${name}-sent`)
    const incoming = path.join(studio.data, 'incoming', 'delivered', laptop.id).replace(/'/g, `'\\''`)
    const program = withProgram(lab, studio, name,
        `arrived() { find '${incoming}' -type f -name '${'?'.repeat(64)}'; }`, `note() { arrived | wc -l >> '${log}'; }`,
        ...before, '[ "$2" = rsync-in ] || exec $real "$@"', '$real "$@"; status=$?; note; exit $status')
    return {
        link: lab.link(laptop, program),
        sent: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\s+/).map(Number) : [],
    }
}

/** For a script of `withProgram`: the rsync there ends soon after nothing moves any more. */
const shortly = (...start: readonly string[]): string =>
    `a=$1 b=$2 c=$3; shift ${3 + start.length}; set -- "$a" "$b" "$c" ${start.join(' ')} --timeout=8 "$@"`

/** A command that lets so many bytes through and drops the rest. It makes a file when that begins. Not head: it takes no socket. */
const first = (bytes: number, done = '/dev/null'): string => `'${process.execPath}' -e '
let left = ${bytes}
process.stdin.on("data", chunk => {
    if (left > 0) process.stdout.write(chunk.subarray(0, left))
    left -= chunk.length
    if (left <= 0) require("fs").writeFileSync("${done}", "")
})'`

describe('moving audio', () => {
    it('sends and fetches audio byte for byte, and the stored files are read-only', async () => {
        const [ours, theirs] = [[...texts('ours', 12), '', '\0\r\n\xff', 'big '.repeat(500_000)], texts('theirs', 12)]
        const steps: SyncProgress[] = []
        const deps = await depsOf(laptop, {limits, onProgress: step => steps.push(step)})
        const sent = put(laptop, ours)
        expect(await sendAudio(link, sent, deps)).toEqual({confirmed: sent, unconfirmed: [], ...NOTHING_WRONG})
        expectStored(studio, ours)
        const fetched = put(studio, theirs)
        expect(await fetchAudio(link, fetched, deps)).toEqual({fetched, lacking: [], ...NOTHING_WRONG})
        expectStored(laptop, theirs)

        const bytes = (of: readonly {size: number}[]): number => of.reduce((sum, {size}) => sum + size, 0)
        const step = (direction: string, of: typeof sent, files: number) =>
            ({machine: 'studio', direction, files, ofFiles: of.length, bytes: bytes(of.slice(0, files)), ofBytes: bytes(of)})
        expect(steps).toEqual([step('sending', sent, 10), step('sending', sent, 15), step('fetching', fetched, 10), step('fetching', fetched, 12)])
        // Nothing stays in the places where audio arrives.
        expect([incomingOf(studio), incomingOf(laptop)]).toEqual([[], []])
    })

    it('contacts nobody if there is nothing to move', async () => {
        const nowhere = lab.link(laptop, {peer: {...studio.peer, address: NOT_LISTENING}})
        const deps = await depsOf(laptop)
        expect(await sendAudio(nowhere, [], deps)).toEqual({confirmed: [], unconfirmed: [], ...NOTHING_WRONG})
        expect(await fetchAudio(nowhere, [], deps)).toEqual({fetched: [], lacking: [], ...NOTHING_WRONG})
    })

    it('takes a file that arrived damaged for refused: it is not stored, and is sent again by the next sync', async () => {
        const [good, bad] = texts('damaged on the way', 2)
        const contents = put(laptop, [good, bad])
        overwrite(storedAt(laptop, bad), bad.toUpperCase())
        const deps = await depsOf(laptop)
        expect(await sendAudio(link, contents, deps))
            .toEqual({confirmed: [contentOf(good)], unconfirmed: [contentOf(bad)], ...NOTHING_WRONG})
        expect(isStored(studio, bad)).toBe(false)
        expect(await link.lacking(contents)).toEqual([contentOf(bad)])

        overwrite(storedAt(laptop, bad), bad)
        expect(await sendAudio(link, [contentOf(bad)], deps)).toEqual({confirmed: [contentOf(bad)], unconfirmed: [], ...NOTHING_WRONG})
        expectStored(studio, [good, bad])
    })

    it('a sound file that is stored already stays as it is', async () => {
        const [text] = texts('stored already', 1)
        const contents = put(laptop, [text])
        put(studio, [text])
        const before = fs.statSync(storedAt(studio, text))
        expect(await sendAudio(link, contents, await depsOf(laptop))).toEqual({confirmed: contents, unconfirmed: [], ...NOTHING_WRONG})
        const {ino, mtimeMs, ctimeMs} = fs.statSync(storedAt(studio, text))
        expect([ino, mtimeMs, ctimeMs]).toEqual([before.ino, before.mtimeMs, before.ctimeMs])
    })

    it('a damaged file there is not confirmed as it is, but replaced and kept beside', async () => {
        const [text] = texts('damaged there', 1)
        const contents = put(laptop, [text])
        put(studio, [text])
        overwrite(storedAt(studio, text), text.toUpperCase())
        expect((await link.adopt(contents)).held).toEqual([])
        expect((await sendAudio(link, contents, await depsOf(laptop))).confirmed).toEqual(contents)
        expectStored(studio, [text])
        expect(fs.readdirSync(path.dirname(storedAt(studio, text))).filter(name => name.startsWith(`${contents[0].hash}.damaged-`)))
            .toHaveLength(1)
    })

    it('damaged-* files are never sent', async () => {
        const [text] = texts('beside a damaged one', 1)
        for (const [from, to, move] of [[laptop, studio, sendAudio], [studio, laptop, fetchAudio]] as const) {
            const contents = put(from, [`${text} of ${from.name}`])
            const file = storedAt(from, `${text} of ${from.name}`)
            fs.writeFileSync(`${file}.damaged-1`, 'damaged')
            await move(link, contents, await depsOf(laptop))
            const there = storedAt(to, `${text} of ${from.name}`)
            expect(fs.readdirSync(path.dirname(there)).filter(name => name.startsWith(contents[0].hash))).toEqual([contents[0].hash])
        }
    })

    it('of ten files, three gone from the sender and one damaged on the way: six are confirmed, and four are lacking when asked again', async () => {
        const ten = texts('ten sent', 10)
        const contents = put(laptop, ten)
        ;[0, 4, 9].forEach(index => fs.rmSync(storedAt(laptop, ten[index])))
        overwrite(storedAt(laptop, ten[6]), ten[6].toUpperCase())
        const result = await sendAudio(link, contents, await depsOf(laptop))
        const lacking = [0, 4, 6, 9].map(index => contents[index])
        expect(result).toEqual({confirmed: contents.filter(content => !lacking.includes(content)), unconfirmed: lacking, ...NOTHING_WRONG})
        expect(await link.lacking(contents)).toEqual(lacking)
    })

    it('fetching counts in the same way: six fetched, four lacking', async () => {
        const ten = texts('ten fetched', 10)
        const contents = put(studio, ten)
        ;[0, 4, 9].forEach(index => fs.rmSync(storedAt(studio, ten[index])))
        overwrite(storedAt(studio, ten[6]), ten[6].toUpperCase())
        const lacking = [0, 4, 6, 9].map(index => contents[index])
        expect(await fetchAudio(link, contents, await depsOf(laptop)))
            .toEqual({fetched: contents.filter(content => !lacking.includes(content)), lacking, ...NOTHING_WRONG})
        expect(lacking.map(({hash}) => ten.findIndex(text => contentOf(text).hash === hash)).filter(index => isStored(laptop, ten[index]))).toEqual([])
    })

    it('a file that arrived but whose confirmation was lost is unconfirmed, and the next run does not send it again', async () => {
        const contents = put(laptop, texts('confirmation lost', 3))
        // The first question to adopt is about what an earlier run has left.
        const {link: losing, sent} = counting('losing', 'if [ "$2" = adopt ] && [ $n = 2 ]; then $real "$@" > /dev/null; cut; fi')
        const deps = await depsOf(laptop)
        const lost = await sendAudio(losing, contents, deps)
        expect(lost).toMatchObject({confirmed: [], unconfirmed: contents, problem: {code: 'UNREACHABLE'}})
        expect(await losing.lacking(contents)).toEqual([])
        expect(await sendAudio(losing, contents, deps)).toEqual({confirmed: contents, unconfirmed: [], ...NOTHING_WRONG})
        expect(sent()).toEqual([3])
    })

    it('a file that arrived but was never looked at is not sent again either', async () => {
        const contents = put(laptop, texts('never looked at', 3))
        const {link: losing, sent} = counting('not-asked', 'if [ "$2" = adopt ] && [ $n = 2 ]; then cut; fi')
        const deps = await depsOf(laptop)
        expect(await sendAudio(losing, contents, deps)).toMatchObject({confirmed: [], unconfirmed: contents})
        expect(await losing.lacking(contents)).toEqual(contents)
        expect(await sendAudio(losing, contents, deps)).toEqual({confirmed: contents, unconfirmed: [], ...NOTHING_WRONG})
        expect(sent()).toEqual([3])
    })

    it('a connection cut in the third batch keeps the first two, and the next run sends only the rest', async () => {
        const contents = put(laptop, texts('cut', 35, 20_000))
        // Five files get through. The rsync there still waits for more after the cut, as Apple's does until its time is over.
        const {link: cutting, sent} = counting('cutting', 'if [ "$2 $n" = "rsync-in 3" ]; then', '  exec 3<&0', shortly('--server'),
            `  (${first(110_000)} <&3 | $real "$@") &`,
            '  for i in $(seq 200); do [ $(arrived | wc -l) -ge 5 ] && break; sleep 0.1; done', '  note; cut', 'fi')
        const deps = await depsOf(laptop, {limits})
        const cut = await sendAudio(cutting, contents, deps)
        expect(cut).toMatchObject({confirmed: contents.slice(0, 20), unconfirmed: contents.slice(20), problem: {code: 'UNREACHABLE'}})
        expect(sent()).toEqual([10, 10, 5])

        const rest = await link.lacking(contents)
        expect(rest).toEqual(contents.slice(20))
        expect(await sendAudio(cutting, rest, deps)).toEqual({confirmed: rest, unconfirmed: [], ...NOTHING_WRONG})
        expect(sent()).toEqual([10, 10, 5, 10])
        expect(incomingOf(studio)).toEqual([])
    })

    it('the same holds for fetching: what came before the cut stays, and the next run fetches the rest', async () => {
        const contents = put(studio, texts('cut while fetching', 35, 20_000))
        const done = path.join(lab.sshLab.home, 'cutting-out-done')
        const cutting = lab.link(laptop, withProgram(lab, studio, 'cutting-out', '[ "$2 $n" = "rsync-out 3" ] || exec $real "$@"',
            'exec 3<&0', shortly('--server', '--sender'), `($real "$@" <&3 | ${first(110_000, done)}) &`,
            `for i in $(seq 200); do [ -e '${done}' ] && break; sleep 0.1; done`, 'sleep 1; cut'))
        const deps = await depsOf(laptop, {limits})
        const {fetched, lacking, problem} = await fetchAudio(cutting, contents, deps)
        expect(problem?.code).toBe('UNREACHABLE')
        expect(fetched.slice(0, 20)).toEqual(contents.slice(0, 20))
        expect(fetched.length).toBeGreaterThan(20)
        expect(fetched.length).toBeLessThan(30)
        expect([...fetched, ...lacking]).toHaveLength(35)
        expect(await fetchAudio(cutting, lacking, deps)).toEqual({fetched: lacking, lacking: [], ...NOTHING_WRONG})
    })

    it('an error of our own disk after the first batch is told with what had arrived, and as our own', async () => {
        const contents = put(studio, texts('disk trouble', 25))
        const deps = await depsOf(laptop, {limits})
        const failing = (after: number, code: string) => {
            let left = after
            const adopt: typeof deps.store.adopt = async folder => {
                if (left-- === 0) {
                    throw Object.assign(new Error(`${code}: no luck, open 'x'`), {code})
                }
                return deps.store.adopt(folder)
            }
            return {...deps, store: {...deps.store, adopt}}
        }
        // The first call takes in what was left before.
        const {fetched, lacking, problem, isOwn} = await fetchAudio(link, contents, failing(3, 'EIO'))
        expect([fetched.length, lacking.length, isOwn]).toEqual([20, 5, true])
        expect(problem).toMatchObject({code: 'COMMAND_FAILED', message: expect.stringContaining('EIO: no luck')})
        expect(await fetchAudio(link, lacking, failing(0, 'ENOSPC'))).toMatchObject({fetched: [], problem: {code: 'NO_SPACE'}, isOwn: true})
        expect(await fetchAudio(link, lacking, deps)).toEqual({fetched: lacking, lacking: [], ...NOTHING_WRONG})
    })

    it('two machines deliver to one at the same time, and all of it arrives', async () => {
        const attic = lab.twin(studio, 'attic')
        const both = texts('from both', 20)
        const [one, two] = [[...texts('from the laptop', 20), ...both], [...both, ...texts('from the attic', 20)]]
        const sending = [[laptop, one], [attic, two]] as const
        const results = await Promise.all(sending.map(async ([from, audio]) =>
            sendAudio(lab.link(from, studio), put(from, audio), await depsOf(from, {limits}))))
        expect(results).toEqual(sending.map(([, audio]) => ({confirmed: audio.map(contentOf), unconfirmed: [], ...NOTHING_WRONG})))
        expectStored(studio, [...one, ...two])
    })

    it('a machine can fetch from another while that one delivers to it', async () => {
        const [here, there] = [texts('from here', 30), texts('from there', 30)]
        put(laptop, here)
        put(studio, there)
        const back = lab.link(studio, laptop)
        const [fetched, delivered] = await Promise.all([
            fetchAudio(link, there.map(contentOf), await depsOf(laptop, {limits})),
            sendAudio(back, there.map(contentOf), await depsOf(studio, {limits: {...limits, files: 7}})),
        ])
        expect(fetched).toEqual({fetched: there.map(contentOf), lacking: [], ...NOTHING_WRONG})
        expect(delivered).toEqual({confirmed: there.map(contentOf), unconfirmed: [], ...NOTHING_WRONG})
        expectStored(laptop, there)
        // And both ways at once.
        const [sent, theirs] = await Promise.all([
            sendAudio(link, here.map(contentOf), await depsOf(laptop, {limits})),
            fetchAudio(back, here.map(contentOf), await depsOf(studio, {limits: {...limits, files: 7}})),
        ])
        expect([sent.unconfirmed, theirs.lacking]).toEqual([[], []])
        expectStored(studio, here)
    })

    it('what the other machine turns out not to have is told, and the rest arrives', async () => {
        const all = texts('some of it not there', 25)
        const contents = put(studio, all)
        // Whatever the order of the names, Apple's rsync sends nothing that comes after a missing one.
        const gone = [...contents].sort((a, b) => a.hash < b.hash ? -1 : 1).filter((_, index) => index % 8 === 1)
        all.filter(text => gone.some(({hash}) => hash === contentOf(text).hash)).forEach(text => fs.rmSync(storedAt(studio, text)))
        const {fetched, lacking, problem} = await fetchAudio(link, contents, await depsOf(laptop, {limits}))
        expect(new Set(lacking)).toEqual(new Set(gone))
        expect(fetched).toHaveLength(25 - gone.length)
        expect(problem).toBeNull()
    })

    it('is NO_SPACE before anything moves if the disk would keep less than 1 GiB, with both numbers', async () => {
        const GIB = 1024 ** 3
        const contents = {sending: put(laptop, texts('no space there', 2, 1000)), fetching: put(studio, texts('no space here', 2, 1000))}
        const watched = lab.link(laptop, withProgram(lab, studio, 'full', 'exec $real "$@"'))
        const move = async (direction: 'sending' | 'fetching', freeBytes: number, sharesBlocks: boolean) => {
            // Each file is a batch.
            const deps = {...await depsOf(laptop, {limits: {...limits, files: 1}}), sharesBlocks: true, freeBytes: async () => 2 ** 50}
            return direction === 'fetching'
                ? fetchAudio(watched, contents.fetching, {...deps, sharesBlocks, freeBytes: async () => freeBytes})
                : sendAudio({...watched, hello: async () => ({...await watched.hello(), freeBytes, sharesBlocks})}, contents.sending, deps)
        }
        for (const [direction, where] of [['sending', 'studio'], ['fetching', 'this machine']] as const) {
            // Where copies do not share blocks, one batch is there twice for a while.
            for (const [needed, sharesBlocks, told] of [[2000, true, '2.0 KB'], [3000, false, '3.0 KB']] as const) {
                const error = await refusal(move(direction, GIB + needed - 1, sharesBlocks))
                expect(error.code).toBe('NO_SPACE')
                ;[where, told, '1.1 GB'].forEach(part => expect(error.message).toContain(part))
            }
        }
        expect([timesAsked(lab, 'full', 'rsync-in'), timesAsked(lab, 'full', 'rsync-out')]).toEqual([0, 0])
        expect((await move('sending', GIB + 3000, false)).problem).toBeNull()
        expect((await move('fetching', GIB + 2000, true)).problem).toBeNull()
        expect(await link.lacking(contents.sending)).toEqual([])
    })

    it('a connection that cannot be made is UNREACHABLE, also if only rsync cannot make it, with what ssh said', async () => {
        const contents = put(laptop, texts('nobody there', 2))
        const deps = await depsOf(laptop)
        const nowhere = lab.link(laptop, {peer: {...studio.peer, address: NOT_LISTENING}})
        const said = {code: 'UNREACHABLE', message: expect.stringContaining('Connection refused')}
        expect(await refusal(sendAudio(nowhere, contents, deps))).toMatchObject(said)
        const later = {...link, peer: nowhere.peer}
        expect(await sendAudio(later, contents, deps)).toMatchObject({confirmed: [], problem: said})
        put(studio, texts('nobody there to fetch from', 2))
        expect(await fetchAudio(later, texts('nobody there to fetch from', 2).map(contentOf), deps)).toMatchObject({fetched: [], problem: said})
    })

    it('an error of the program there that starts rsync arrives with its code and message', async () => {
        const contents = put(laptop, texts('refused there', 1))
        const odd = lab.link(laptop, withProgram(lab, studio, 'odd-words', '[ "$2" = rsync-in ] || exec $real "$@"', 'exec $real "$@" /etc'))
        const {problem} = await sendAudio(odd, contents, await depsOf(laptop))
        expect(problem).toMatchObject({code: 'PEER_FAILED', message: expect.stringContaining('On studio: Not how rsync is started')})
    })

    it('a program there that is not found for rsync is told as for any question', async () => {
        const contents = put(laptop, texts('not found there', 1))
        const lost = {...link, peer: {...studio.peer, program: '/nowhere/sample-library'}}
        expect((await sendAudio(lost, contents, await depsOf(laptop))).problem)
            .toMatchObject({code: 'PEER_FAILED', message: expect.stringMatching(/not found on studio.*rsync-in.*--program/)})
        const spaced = {...link, peer: {...studio.peer, program: '"/nowhere/My Disk/sample-library"'}}
        expect((await sendAudio(spaced, contents, await depsOf(laptop))).problem)
            .toMatchObject({code: 'PEER_FAILED', message: expect.stringMatching(/not found on studio.*My Disk.*rsync-in.*--program/)})
    })
})

describe('what a list of files asks of rsync-out', () => {
    it('only sound audio leaves the store: no damaged file, nothing beside it, and nothing through a link', async () => {
        const [good, linked] = texts('asked for', 2)
        const {hash} = put(studio, [good])[0]
        fs.writeFileSync(`${storedAt(studio, good)}.damaged-1`, 'damaged')
        const secret = path.join(studio.root, 'secret')
        fs.writeFileSync(secret, 'secret')
        const target = contentOf(linked).hash
        const first = target.slice(0, 2)
        fs.mkdirSync(path.dirname(storedAt(studio, linked)), {recursive: true})
        fs.symlinkSync(secret, storedAt(studio, linked))
        const to = path.join(laptop.root, 'taken')
        const ask = async (rsync: string, ...names: readonly string[]): Promise<string[]> => {
            fs.rmSync(to, {recursive: true, force: true})
            fs.mkdirSync(to)
            spawnSync(rsync, ['-rt', '--files-from=-', '-e', (await link.ssh()).join(' '), `--rsync-path=${studio.peer.program} peer rsync-out ${laptop.id}`,
                'studio:./', `${to}/`], {input: names.map(name => `${name}\n`).join('')})
            return below(to).map(name => path.basename(name)).filter(name => name.length > 2)
        }
        for (const rsync of [apple, three].flatMap(file => file ?? [])) {
            const within = `${hash.slice(0, 2)}/${hash}`
            expect(await ask(rsync, within)).toEqual([hash])
            for (const names of [[`${within}.damaged-1`], ['../machine.json'], ['../journal/./HEAD'], ['/etc/hosts'], [`${first}/${target}`]]) {
                expect([names, await ask(rsync, ...names)]).toEqual([names, []])
            }
            // The whole folder.
            const all = await ask(rsync, '.')
            expect(all).toContain(hash)
            expect(all.filter(name => !/^[0-9a-f]{64}$/.test(name) || name === target)).toEqual([])
        }
        fs.unlinkSync(storedAt(studio, linked))
    })
})

describe('batches', () => {
    const sized = (...sizes: readonly number[]) => sizes.map((size, index) => ({hash: `${index}`, size}))
    const shape = (...sizes: readonly number[]) => toBatches(sized(...sizes), {files: 3, bytes: 10}).map(batch => batch.map(({size}) => size))

    test('hold at most 1,000 files or 1 GiB', () => {
        expect(DEFAULT_LIMITS).toMatchObject({files: 1000, bytes: 1024 ** 3})
        expect(shape()).toEqual([])
        expect(shape(1, 1, 1, 1)).toEqual([[1, 1, 1], [1]])
        expect(shape(5, 5, 1)).toEqual([[5, 5], [1]])
        expect(shape(1, 11, 1)).toEqual([[1], [11], [1]])
    })
})

const title = "works with Apple's rsync and rsync 3 on either side"
const notTried = `${title}: NOT TRIED, as only one is here: ${JSON.stringify(rsyncs)}`
if (pairings.length === 0) {
    // A run of many files does not list the tests that it skipped.
    console.warn(notTried)
}
const pairing = pairings.length > 0 ? it.each(pairings) : it.skip.each([['-', '-']])

describe('each rsync', () => {
    const theirs = (file: string, name: string, line = 'exec $real "$@"') =>
        withProgram(lab, studio, name, `PATH='${path.dirname(file)}':"$PATH"; export PATH`, line)

    pairing(pairings.length > 0 ? `${title}: %s here, %s there` : notTried, async (here, there) => {
        const name = `pair-${pairings.findIndex(pair => pair[0] === here && pair[1] === there)}`
        const paired = lab.link(laptop, theirs(there, name))
        const deps = await depsOf(laptop, {limits, runner: runningRsync(here)})
        const [ours, others] = [texts(`${name} ours`, 15, 5000), texts(`${name} theirs`, 15, 5000)]
        const sent = put(laptop, ours)
        const offered = put(studio, others)
        // One that is missing and one that is damaged, on both sides.
        fs.rmSync(storedAt(laptop, ours[3]))
        fs.rmSync(storedAt(studio, others[3]))
        overwrite(storedAt(laptop, ours[5]), 'x'.repeat(5000))
        overwrite(storedAt(studio, others[5]), 'x'.repeat(5000))
        const without = (contents: typeof sent) => contents.filter((_, index) => index !== 3 && index !== 5)
        const bad = (contents: typeof sent) => [contents[3], contents[5]]
        expect(await sendAudio(paired, sent, deps)).toEqual({confirmed: without(sent), unconfirmed: bad(sent), ...NOTHING_WRONG})
        expect(await fetchAudio(paired, offered, deps)).toEqual({fetched: without(offered), lacking: bad(offered), ...NOTHING_WRONG})
        expect([timesAsked(lab, name, 'rsync-in'), timesAsked(lab, name, 'rsync-out')]).toEqual([2, 2])
    })

    pairing(pairings.length > 0 ? 'moves audio both ways if the command there has quotes and spaces: %s here, %s there' : notTried, async (here, there) => {
        const name = `quoted-${pairings.findIndex(pair => pair[0] === here && pair[1] === there)}`
        const plain = theirs(there, name).peer
        const dir = path.join(path.dirname(plain.program), `My  Disk ~ ${name}`)
        fs.mkdirSync(dir)
        fs.renameSync(plain.program, path.join(dir, 'run it.sh'))
        for (const [quote, files] of [['"', 2], ["'", 3]] as const) {
            const spaced = lab.link(laptop, {peer: {...plain, program: `env WHERE=${quote}${dir}${quote} ${quote}${dir}/run it.sh${quote}`}})
            const deps = await depsOf(laptop, {runner: runningRsync(here)})
            const sent = put(laptop, texts(`${name} ${files} ours`, files))
            const offered = put(studio, texts(`${name} ${files} theirs`, files))
            expect(await sendAudio(spaced, sent, deps)).toEqual({confirmed: sent, unconfirmed: [], ...NOTHING_WRONG})
            expect(await fetchAudio(spaced, offered, deps)).toEqual({fetched: offered, lacking: [], ...NOTHING_WRONG})
        }
    })

    it.each([apple, three].flatMap(file => file ?? []))('a transfer that stands still is ended with UNREACHABLE by %s', async here => {
        const contents = put(laptop, texts(`still ${here}`, 2))
        const offered = put(studio, texts(`still there ${here}`, 2))
        const name = `still-${path.dirname(here).replace(/\W/g, '')}`
        const still = lab.link(laptop, withProgram(lab, studio, name, 'case "$2" in rsync-*) exec sleep 25;; esac', 'exec $real "$@"'))
        const deps = await depsOf(laptop, {limits: {...limits, idleS: 2}, runner: runningRsync(here)})
        const begun = Date.now()
        const said = {code: 'UNREACHABLE', message: expect.stringContaining('Nothing moved')}
        expect(await sendAudio(still, contents, deps)).toMatchObject({confirmed: [], problem: said})
        expect(await fetchAudio(still, offered, deps)).toMatchObject({fetched: [], problem: said})
        expect(Date.now() - begun).toBeLessThan(20_000)
    })
})
