import {onlyHeld} from "@/manager/holding/rules"
import {EVERYTHING, partWith} from "@/manager/holding/part"
import {ConflictEntry} from "@/manager/merge/types"
import {allVersionsOf, neededBy, versionsBy} from "@/manager/sync/needed"
import {SampleRecord} from "@/manager/types"

const contentOf = (hash: string) => ({hash, size: hash.length})
const record = (id: string, path: string, hash: string, deleted = false): SampleRecord => ({id, path, content: contentOf(hash), deleted})
const mapOf = <T extends {readonly id: string}>(...all: readonly T[]): ReadonlyMap<string, T> => new Map(all.map(each => [each.id, each]))
const edited = (id: string, ...hashes: readonly string[]): ConflictEntry =>
    ({id, content: hashes.map((hash, index) => ({value: contentOf(hash), change: `${index}`}))})

const DRUMS = partWith(onlyHeld(['Drums']))
const records = mapOf(record('a', 'Drums/a.wav', 'a2'), record('b', 'Bass/b.wav', 'b2'), record('c', 'Drums/c.wav', 'same'),
    record('d', 'Bass/d.wav', 'same'), record('e', 'Drums/e.wav', 'e1', true), record('f', 'Bass/f.wav', 'f1', true))

describe('what a machine needs', () => {
    it('is what the samples have that belong there, each content once, with what conflicts give them', () => {
        const conflicts = mapOf(edited('a', 'a2', 'a3'), edited('b', 'b2', 'b3'), edited('e', 'e1', 'e2'))
        expect(neededBy(DRUMS, {records, conflicts})).toEqual(['a2', 'a3', 'same'].map(contentOf))
        expect(neededBy(EVERYTHING, {records, conflicts})).toEqual(['a2', 'a3', 'b2', 'b3', 'same'].map(contentOf))
    })

    it('with every version it is all that these have had, also those that are deleted or shown no longer', () => {
        const samples = new Map([['a', ['a2', 'a1']], ['b', ['b2', 'b1']], ['e', ['e1']], ['f', ['f1']]].map(([id, hashes]) =>
            [`${id}`, {lastPath: 'Elsewhere/x.wav', contents: new Map([...hashes].map(hash => [hash, hash.length]))}]))
        samples.set('copy', {lastPath: 'Drums/a (copy).wav', contents: new Map([['a3', 2], ['a1', 2]])})
        samples.set('other copy', {lastPath: 'Bass/b (copy).wav', contents: new Map([['b3', 2]])})
        expect(versionsBy(DRUMS, records, samples)).toEqual(['a2', 'a1', 'e1', 'a3'].map(contentOf))
        expect(allVersionsOf(samples)).toEqual(['a2', 'a1', 'b2', 'b1', 'e1', 'f1', 'a3', 'b3'].map(contentOf))
    })
})
