/** All that each sample has been, as the journal tells it. Two samples can have a record of the very same text, which git keeps once. */
import {randomUUID} from "node:crypto"
import {journalFile, serializeRecord} from "@/manager/record"
import {ChangeId, ContentHash, LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {createJournalLab, JournalLab, Station} from "./journal-lab"

const hashOf = (digit: string): ContentHash => digit.repeat(64)

function record(path: LibraryPath, digit: string, id: SampleId = randomUUID()): SampleRecord {
    return {id, path, content: {hash: hashOf(digit), size: 10}, deleted: false}
}

/** What the journal's files of these records are. */
const filesOf = (...records: readonly SampleRecord[]): Record<string, string> =>
    Object.fromEntries(records.map(each => [journalFile(each.id), serializeRecord(each)]))

let lab: JournalLab
let ours: Station
beforeEach(async () => {
    lab = await createJournalLab()
    ours = await lab.station('ours')
})
afterEach(() => lab.cleanUp())

/** The last path of a sample, and the first digit of each content that it has had. */
async function told({journal}: Station, {id}: SampleRecord, at?: ChangeId): Promise<readonly [LibraryPath | undefined, string]> {
    const found = (await journal.samples(at)).get(id)
    return [found?.lastPath, [...found?.contents.keys() ?? []].map(hash => hash[0]).sort().join('')]
}

const KICK = record('Drums/kick.wav', 'a')
/** Another sample whose record has the same text. */
const AGAIN = record('Drums/kick.wav', 'a')
const LOUDER = {...KICK, content: {hash: hashOf('b'), size: 10}}
const KEPT = {...LOUDER, path: 'Keep/kick.wav'}

describe('a text that two samples share', () => {
    it('counts for both, whichever had it first', async () => {
        for (const files of [KICK, LOUDER, KEPT]) {
            await ours.commitRaw(filesOf(files))
        }
        const before = await ours.journal.head()
        await ours.commitRaw(filesOf(AGAIN))
        expect([await told(ours, KICK), await told(ours, AGAIN)]).toEqual([['Keep/kick.wav', 'ab'], ['Drums/kick.wav', 'a']])
        const versions = await ours.journal.contentsBySample()
        expect(versions.get(KICK.id)).toEqual(new Set([hashOf('a'), hashOf('b')]))
        // Only what the asked change leads to is told.
        expect([await told(ours, KICK, before), await told(ours, AGAIN, before)]).toEqual([['Keep/kick.wav', 'ab'], [undefined, '']])
    })

    it('counts for both if one change wrote it for both, and one of them is edited later', async () => {
        await ours.commitRaw(filesOf(KICK, AGAIN))
        await ours.commitRaw(filesOf(KEPT))
        expect([await told(ours, KICK), await told(ours, AGAIN)]).toEqual([['Keep/kick.wav', 'ab'], ['Drums/kick.wav', 'a']])
    })

    it('counts for a sample that had it only on the second side of a merge', async () => {
        await ours.commitRaw(filesOf(KICK))
        const theirs = await lab.station('theirs', ours)
        await theirs.commitRaw(filesOf(AGAIN))
        const kept = {...KEPT, id: AGAIN.id}
        await theirs.commitRaw(filesOf(kept))
        await ours.commitRaw(filesOf(record('Bass/sub.wav', 'c')))
        await ours.commitRaw(filesOf(kept), {mergedWith: await ours.receive(theirs)})
        expect([await told(ours, KICK), await told(ours, AGAIN)]).toEqual([['Drums/kick.wav', 'a'], ['Keep/kick.wav', 'ab']])
    })

    it('counts for a sample that only the merge itself gave it', async () => {
        await ours.commitRaw(filesOf(KICK, {...AGAIN, path: 'Drums/other.wav', content: LOUDER.content}))
        const theirs = await lab.station('theirs', ours)
        await theirs.commitRaw(filesOf(record('Bass/sub.wav', 'c')))
        await ours.commitRaw(filesOf(record('Bass/low.wav', 'd')))
        await ours.commitRaw(filesOf(AGAIN), {mergedWith: await ours.receive(theirs)})
        await ours.commitRaw(filesOf({...AGAIN, path: 'Drums/last.wav', content: {hash: hashOf('e'), size: 10}}))
        expect([await told(ours, KICK), await told(ours, AGAIN)]).toEqual([['Drums/kick.wav', 'a'], ['Drums/last.wav', 'abe']])
    })

    it('does not hide that it was once filed in a wrong place', async () => {
        await ours.commitRaw(filesOf(KICK))
        const wrong = `records/zz/zz/${AGAIN.id}`
        await ours.commitRaw({[wrong]: serializeRecord(AGAIN)})
        await ours.commitRaw({[wrong]: null})
        expect((await ours.journal.problems()).join('\n')).toContain(wrong)
    })
})

describe('the last path', () => {
    /** Both sides move the sample, each also through a place where the other had it, and the merge keeps ours. */
    async function movedOnBothSides(files: Record<string, string | null>): Promise<void> {
        const at = (path: LibraryPath): Record<string, string> => filesOf({...KICK, path})
        await ours.commitRaw(filesOf(KICK))
        const theirs = await lab.station('theirs', ours)
        for (const path of ['one.wav', 'two.wav', 'theirs.wav']) {
            await theirs.commitRaw(at(path))
        }
        for (const path of ['theirs.wav', 'one.wav', 'ours.wav']) {
            await ours.commitRaw(at(path))
        }
        await ours.commitRaw(files, {mergedWith: await ours.receive(theirs)})
        await ours.commitRaw(filesOf(record('Bass/sub.wav', 'c')))
    }

    it('is where the sample is, though the other side moved it too', async () => {
        await movedOnBothSides({})
        expect(await told(ours, KICK)).toEqual(['ours.wav', 'a'])
    })

    it('is where our side had it, if the merge dropped it', async () => {
        await movedOnBothSides({[journalFile(KICK.id)]: null})
        expect(await told(ours, KICK)).toEqual(['ours.wav', 'a'])
    })

    it('is where the sample is again, if it was there before', async () => {
        for (const each of [KICK, KEPT, KICK]) {
            await ours.commitRaw(filesOf(each))
        }
        expect(await told(ours, KICK)).toEqual(['Drums/kick.wav', 'ab'])
    })
})
