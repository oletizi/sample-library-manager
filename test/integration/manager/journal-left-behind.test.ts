/** What a refused history leaves in the journal is no problem of it, and hides none. */
import fs from "node:fs"
import path from "node:path"
import {inboxRef} from "@/manager/journal/passing-refs"
import {SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, runner, Station} from "./journal-lab"
import {commitTree, commitUrl, MALFORMED, store} from "./malformed"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'

function sample(name: string): SampleRecord {
    return {id: S, path: name, content: {hash: '1'.repeat(64), size: 10}, deleted: false}
}

let lab: JournalLab
let base: Station
/** Has enough changes of its own that git keeps a delivery of them as a pack. */
let busy: Station
let a: Station

beforeAll(async () => {
    lab = await createJournalLab()
    base = await lab.station('base')
    await base.change(sample('s.wav'))
    busy = await lab.station('busy', base)
    for (let i = 0; i < 40; i++) {
        await busy.change(sample(`${i}.wav`))
    }
})

beforeEach(async () => {
    a = await lab.station('a', base)
})

afterAll(() => lab.cleanUp())

const packs = (): string[] => fs.readdirSync(path.join(a.dir, 'objects', 'pack')).filter(name => name.endsWith('.pack'))

/** Delivers as a machine would that does not have git check anything. */
async function refuseFrom(b: Station): Promise<void> {
    const ref = inboxRef(b.machine.id, new Date())
    await b.git(['push', '--quiet', a.dir, `main:${ref}`])
    await expect(a.journal.accept(ref, b.machine.id)).rejects.toMatchObject({code: 'JOURNAL_REFUSED'})
}

it.each(Object.entries(MALFORMED))('a refused delivery of over 100 objects, with %s, is no problem', async (_, commit) => {
    const b = await lab.station('b', busy)
    await commit(b)
    await refuseFrom(b)
    expect(packs()).toHaveLength(1)
    expect(await a.journal.problems()).toEqual([])
    await a.change(sample('later.wav'))
    expect(await a.journal.problems()).toEqual([])
})

it('damage to a pack of our own is told of beside a refused one', async () => {
    await a.git(['repack', '-a', '-d', '-q'])
    const [own] = packs()
    const b = await lab.station('b', busy)
    await MALFORMED['an author without an address'](b)
    await refuseFrom(b)
    expect(packs()).toHaveLength(2)
    expect(await a.journal.problems()).toEqual([])

    const silent: string[] = []
    for (const name of [own, own.replace(/pack$/, 'idx')]) {
        const file = path.join(a.dir, 'objects', 'pack', name)
        const whole = fs.readFileSync(file)
        const {length} = whole
        const look = async (damage: string) => {
            // The status alone would not say what is wrong.
            if ((await a.journal.problems()).every(line => line.startsWith('git fsck failed'))) {
                silent.push(`${path.extname(name)}: ${damage}`)
            }
        }
        fs.chmodSync(file, 0o644)
        for (const at of [0, 5, 11, 13, 40, ...[0.2, 0.4, 0.6, 0.8, 0.9].map(part => Math.floor(length * part)), length - 30, length - 1]) {
            const changed = Buffer.from(whole)
            changed[at] ^= 0x41
            fs.writeFileSync(file, changed)
            await look(`byte ${at} of ${length}`)
        }
        for (const size of [0, 10, Math.floor(length / 2), length - 1]) {
            fs.writeFileSync(file, whole.subarray(0, size))
            await look(`cut to ${size}`)
        }
        fs.rmSync(file)
        await look('missing')
        fs.writeFileSync(file, whole)
    }
    expect(silent).toEqual([])
    expect(await a.journal.problems()).toEqual([])
})

it.each([
    ['that is cut short', (raw: Buffer) => raw.subarray(0, -5)],
    ['with an entry without a name', (raw: Buffer) => Buffer.concat([Buffer.from('100644 \0'), Buffer.alloc(20, 1), raw])],
])('a stray folder %s is no problem, and one that is kept is', async (_, damaged) => {
    const raw = await runner.run('git', [`--git-dir=${a.dir}`, 'cat-file', 'tree', 'main^{tree}'])
    const tree = await store(a, 'tree', damaged(raw))
    // Git says what is wrong before it names the folder.
    expect(await a.journal.problems()).toEqual([])
    const before = await a.journal.head()
    const kept = await commitTree(a, tree)
    await a.git(['update-ref', 'refs/heads/main', before])
    expect(await a.journal.problems()).toEqual([])
    await a.git(['update-ref', 'refs/machines/other', kept])
    expect((await a.journal.problems()).join('\n')).toContain(tree)
})

describe('text that git quotes from a refused object', () => {
    const URLS = ['-x\nerror: HEAD is odd\n\nplain words', `-x\nerror in commit ${'1'.repeat(40)}: made up\nmore`, '-x\n', '\n-x\ny']

    it.each([['few', () => base], ['over 100', () => busy]])('is no problem, in a delivery of %s objects', async (_, from) => {
        for (const url of URLS) {
            const b = await lab.station('b', from())
            await commitUrl(b, url)
            await refuseFrom(b)
            expect(await a.journal.problems()).toEqual([])
        }
    })

    it('does not hide what is said of an object that is kept, even with the same words', async () => {
        const kept = await lab.station('kept', base)
        await commitUrl(kept, '-y\nplain words')
        const ref = `refs/machines/${kept.machine.id}`
        await kept.git(['push', '--quiet', a.dir, `main:${ref}`])
        const alone = await a.journal.problems()
        expect(alone).toEqual(expect.arrayContaining([expect.stringMatching(/^error in blob .* -y$/), 'plain words']))
        const b = await lab.station('b', base)
        await commitUrl(b, '-x\nplain words')
        await refuseFrom(b)
        expect(await a.journal.problems()).toEqual(alone)
    })
})
