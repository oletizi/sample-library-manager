import {commitMessage, parseMeta} from "@/manager/journal/change-meta"
import {ChangeMeta, Conflict} from "@/manager/types"
import {thrown} from "../plan-fixtures"

const ID = 'a'.repeat(40)
const SETTLED: readonly Conflict[] = [
    {kind: 'edited-twice', path: 'a\u0007.wav', copies: ['b.wav', 'c.wav']},
    {kind: 'moved-twice', path: 'a.wav', others: ['D/b.wav']},
    {kind: 'name-taken', path: 'a (conflict 1).wav', wanted: 'a.wav', holder: 'A.wav'},
    {kind: 'same-sample', path: 'a.wav'},
    {kind: 'edited-and-deleted', path: 'a.wav'},
]
const RESOLVE: ChangeMeta = {version: 1, kind: 'resolve', machine: 'm', summary: 'Settle', settled: SETTLED}

const parsed = (value: unknown): ChangeMeta => parseMeta(ID, `Settle\n\n${JSON.stringify(value)}\n`)

it('reads back every kind of settled conflict as it was written', () => {
    expect(parseMeta(ID, commitMessage(RESOLVE))).toEqual(RESOLVE)
})

const [TWICE] = SETTLED

it.each<[string, unknown]>([
    ['missing', undefined], ['empty', []], ['null', null], ['no list', TWICE], ['bad in its second', [TWICE, null]],
    ['of an unknown kind', [{kind: 'odd', path: 'a.wav'}]], ['of a kind with a built-in name', [{kind: 'constructor', path: 'a.wav'}]],
    ['without a kind', [{path: 'a.wav'}]], ['without a path', [{kind: 'same-sample'}]],
    ['with a path outside the library', [{kind: 'same-sample', path: '../a.wav'}]],
    ['with a path that is not text', [{kind: 'same-sample', path: 1}]],
    ['without copies', [{kind: 'edited-twice', path: 'a.wav'}]], ['with no copies', [{...TWICE, copies: []}]],
    ['with a copy that is no path', [{...TWICE, copies: ['b.wav', '']}]],
    ['without who has the name', [{kind: 'name-taken', path: 'b.wav', wanted: 'a.wav'}]],
    ['with more than its kind has', [{...TWICE, holder: 'a.wav'}]],
    ['with another field in place of its own', [{kind: 'same-sample', constructor: 'a.wav'}]],
])('refuses a list of settled conflicts that is %s', (_, settled) => {
    expect(thrown(() => parsed({...RESOLVE, settled})).code).toBe('BAD_RECORD')
})

it('refuses such a list in any other change, and does not write what it would refuse', () => {
    expect(thrown(() => parsed({...RESOLVE, kind: 'edit'})).code).toBe('BAD_RECORD')
    expect(thrown(() => commitMessage({...RESOLVE, kind: 'move'})).code).toBe('BAD_RECORD')
    expect(thrown(() => commitMessage({...RESOLVE, settled: []})).code).toBe('BAD_RECORD')
    expect(parsed({...RESOLVE, kind: 'edit', settled: undefined}).kind).toBe('edit')
})
