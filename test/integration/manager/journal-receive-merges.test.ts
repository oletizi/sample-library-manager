/** Merges that no sound program makes. Each rule is tested with either machine's history as the first parent. */
import {conflictFile, serializeConflict} from "@/manager/conflict-record"
import {ShownSamples} from "@/manager/merge/types"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeId, SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, Station} from "./journal-lab"

const S = 'aaaaaaaa-0000-4000-8000-000000000001'
const P_ONLY = 'bbbbbbbb-0000-4000-8000-000000000002'
const Q_ONLY = 'cccccccc-0000-4000-8000-000000000003'
const NEW = 'dddddddd-0000-4000-8000-000000000004'

function sample(id: SampleId, name: string, digit = '1'): SampleRecord {
    return {id, path: name, content: {hash: digit.repeat(64), size: 10}, deleted: false}
}

let lab: JournalLab
/** P and Q have both merged a conflict on S, of which X is the copy. Since then P and Q have each added a sample. */
let p: Station
let q: Station
let x: SampleId
/** Has what P and Q began with. */
let receiver: Station

beforeAll(async () => {
    lab = await createJournalLab()
    receiver = await lab.station('receiver')
    await receiver.change(sample(S, 's.wav'));
    [p, q] = [await lab.station('p', receiver), await lab.station('q', receiver)]
    await p.change(sample(S, 's.wav', '2'))
    await q.change(sample(S, 's.wav', '3'))
    await p.pull(q)
    await q.pull(p)
    x = [...(await p.shown()).conflicts.values()].find(({copyOf}) => copyOf === S)?.id ?? ''
    await p.change(sample(P_ONLY, 'p.wav'))
    await q.change(sample(Q_ONLY, 'q.wav'))
})

afterAll(() => lab.cleanUp())

/** A merge in a journal of its own, with one history as its first parent and the other as its second. */
interface Forged {
    readonly station: Station
    readonly head: ChangeId
}

/**
 * Commits a merge that has what the first parent shows, altered so. Whoever altered P or Q for one case gives copies
 * of them.
 */
async function forge(first: Station, second: Station, alter: (sound: ShownSamples) => ShownSamples): Promise<Forged> {
    const other = await second.journal.head()
    const sound = await lab.station('sound', first)
    await sound.pull(second)
    const station = await lab.station('forger', first)
    await station.receive(second)
    const [before, after] = [await first.shown(), alter(await sound.shown())]
    const files: Record<string, string | null> = {}
    for (const id of new Set([...before.records.keys(), ...after.records.keys()])) {
        const [record, entry] = [after.records.get(id), after.conflicts.get(id)]
        files[journalFile(id)] = record === undefined ? null : serializeRecord(record)
        if (entry !== undefined || before.conflicts.has(id)) {
            files[conflictFile(id)] = entry === undefined ? null : serializeConflict(entry)
        }
    }
    return {station, head: await station.commitRaw(files, {mergedWith: other})}
}

async function expectRefused({station}: Forged, id: SampleId, message: string): Promise<void> {
    const target = await lab.station('target', receiver)
    const before = await target.refs()
    await expect(target.receive(station)).rejects.toMatchObject(
        {code: 'JOURNAL_REFUSED', details: [id], message: expect.stringContaining(message)})
    expect(await target.refs()).toBe(before)
}

function without({records, conflicts}: ShownSamples, ...ids: readonly SampleId[]): ShownSamples {
    return {
        records: new Map([...records].filter(([id]) => !ids.includes(id))),
        conflicts: new Map([...conflicts].filter(([id]) => !ids.includes(id))),
    }
}

function withRecord({records, conflicts}: ShownSamples, record: SampleRecord): ShownSamples {
    return {conflicts, records: new Map([...records, [record.id, record]])}
}

describe.each([['P', 'Q'], ['Q', 'P']])('with %s as the first parent and %s as the second', name => {
    let first: Station
    let second: Station

    beforeEach(async () => {
        const copies = [await lab.station('p', p), await lab.station('q', q)];
        [first, second] = name === 'P' ? copies : copies.reverse()
    })

    it('lets in the sound merge', async () => {
        const {station, head} = await forge(first, second, sound => sound)
        expect(await (await lab.station('target', receiver)).pull(station)).toEqual({head, result: 'forwarded'})
    })

    it.each([['the first parent has', 'first'], ['the second parent has', 'second'], ['both have', 'both']])(
        'refuses one that lacks a sample that only %s', async (_, which) => {
            const [ofFirst, ofSecond] = name === 'P' ? [P_ONLY, Q_ONLY] : [Q_ONLY, P_ONLY]
            const lost = which === 'first' ? ofFirst : which === 'second' ? ofSecond : S
            // Without S its copy has no source, so that goes too.
            const gone = lost === S ? [S, x] : [lost]
            await expectRefused(await forge(first, second, sound => without(sound, ...gone)), lost, 'lacks')
        })

    describe.each([['first', 0], ['second', 1]])('when a copy has become a sample of its own in the %s', (_, index) => {
        beforeEach(async () => {
            await [first, second][index].change({...sample(x, 'x.wav', '9')})
        })

        it('refuses one that has the copy as it was', async () => {
            const old = await p.shown()
            await expectRefused(await forge(first, second, sound => ({
                records: new Map([...sound.records, [S, old.records.get(S) ?? sample(S, '')], [x, old.records.get(x) ?? sample(x, '')]]),
                conflicts: new Map([...sound.conflicts, ...old.conflicts]),
            })), x, 'copy')
        })

        it('refuses one that lacks it', async () => {
            await expectRefused(await forge(first, second, sound => without(sound, x)), x, 'lacks')
        })
    })

    it('refuses one with a value of its own, for a sample of either or of none', async () => {
        for (const own of [sample(P_ONLY, 'own.wav'), sample(Q_ONLY, 'q.wav', '9'), {...sample(P_ONLY, 'p.wav'), deleted: true},
            sample(NEW, 'new.wav')]) {
            await expectRefused(await forge(first, second, sound => withRecord(sound, own)), own.id, 'neither')
        }
    })
})

it('refuses a merge that alters no file and so loses what the second parent made of a copy', async () => {
    const edited = await lab.station('q', q)
    await edited.change(sample(x, 'x.wav', '9'))
    const forger = await lab.station('p', p)
    await forger.receive(edited)
    await forger.commitRaw({[journalFile(Q_ONLY)]: serializeRecord(sample(Q_ONLY, 'q.wav'))},
        {mergedWith: await edited.journal.head()})
    const before = await edited.shown()
    await expect(edited.pull(forger)).rejects.toMatchObject({code: 'JOURNAL_REFUSED', details: [x]})
    expect(await edited.shown()).toEqual(before)
})
