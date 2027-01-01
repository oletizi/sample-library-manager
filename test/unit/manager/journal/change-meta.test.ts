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

const PLAIN = {version: 1, machine: 'm', summary: 'Did it'} as const
const TARGET = 'b'.repeat(40)
const MOVED = {from: 'Drums', to: 'Kits/Drums'}
const BAD_SENDERS: readonly [string, unknown][] = [['from', undefined], ['from', 'My Mac']]
const BAD_TARGETS: readonly [string, unknown][] = [['target', undefined], ['target', 'b'.repeat(39)]]
const BAD_PATHS: readonly [string, unknown][] =
    ['', '../k.wav', 'a//b', 'x'.repeat(256), 'e\u0301.wav', 7].map(value => ['path', value])
const BAD_MOVES: readonly [string, unknown][] = [
    undefined, null, 'Drums', [], {}, {from: 'Drums'}, {to: 'Drums'}, {...MOVED, path: 'Drums'}, {...MOVED, from: ''}, {...MOVED, to: ''},
    {...MOVED, from: '../Drums'}, {...MOVED, to: 'Kits//Drums'}, {...MOVED, to: 'e\u0301'}, {...MOVED, from: 7}, [MOVED],
].map(value => ['moved', value])
/** Everything that a change of each kind can say, in the order in which it is written. */
const FULL: readonly ChangeMeta[] = [
    ...(['init', 'add', 'edit', 'delete', 'hold', 'release'] as const).map(kind => ({...PLAIN, kind})),
    {...PLAIN, kind: 'move', moved: MOVED}, {...PLAIN, kind: 'merge', from: 'other-1'},
    {...PLAIN, kind: 'undo', target: TARGET, path: 'Drums/k.wav'}, {...PLAIN, kind: 'redo', target: TARGET, path: 'Drums/k.wav'},
    {...PLAIN, kind: 'resolve', path: 'Drums/k.wav', settled: SETTLED},
]

describe.each(FULL.map(meta => [meta.kind, meta] as const))('a change of kind %s', (kind, meta) => {
    const others = {from: 'other-1', target: TARGET, path: 'Drums/k.wav', settled: SETTLED, moved: MOVED}

    it('is read back as it was written, also without the path that it can do without', () => {
        expect(parseMeta(ID, commitMessage(meta))).toEqual(meta)
        const {path, ...rest} = meta
        expect(parseMeta(ID, commitMessage({...meta, path: undefined}))).toEqual(rest)
    })

    it.each(Object.entries({...others, odd: 1}).filter(([name]) => !(name in meta)))('has no %s', (name, value) => {
        const more = {...meta, [name]: value}
        expect(thrown(() => parsed(more)).code).toBe('BAD_RECORD')
        expect(thrown(() => commitMessage(more)).code).toBe('BAD_RECORD')
    })

    it.each<[string, unknown]>([
        ['version', 2], ['version', undefined], ['machine', undefined], ['machine', ''], ['machine', 'My Mac'], ['machine', '../x'],
        ['machine', 'x'.repeat(65)], ['summary', undefined], ['summary', 1],
        ...'from' in meta ? BAD_SENDERS : [],
        ...'target' in meta ? BAD_TARGETS : [],
        ...'path' in meta ? BAD_PATHS : [],
        ...'moved' in meta ? BAD_MOVES : [],
    ])('is refused with the %s %j', (name, value) => {
        expect(thrown(() => parsed({...JSON.parse(commitMessage(meta).split('\n')[2]), [name]: value})).code).toBe('BAD_RECORD')
    })
})

it('there is one way only to write each', () => {
    const line = commitMessage(RESOLVE).split('\n')[2]
    expect(parseMeta(ID, line)).toEqual(RESOLVE)
    for (const other of [
        ` ${line}`, line.replace('"version":1', '"version":1.0'), line.replace('"kind"', '"\\u006bind"'),
        line.replace('{"version":1,"kind":"resolve"', '{"kind":"resolve","version":1'),
        line.replace('{"kind":"same-sample","path":"a.wav"}', '{"path":"a.wav","kind":"same-sample"}'),
        line.replace('"version":1', '"version":1,"version":1'),
    ]) {
        expect(other).not.toBe(line)
        expect(thrown(() => parseMeta(ID, other)).code).toBe('BAD_RECORD')
    }
    const move = commitMessage({...PLAIN, kind: 'move', moved: MOVED}).split('\n')[2]
    const swapped = move.replace('{"from":"Drums","to":"Kits/Drums"}', '{"to":"Kits/Drums","from":"Drums"}')
    expect(swapped).not.toBe(move)
    expect(thrown(() => parseMeta(ID, swapped)).code).toBe('BAD_RECORD')
    // Whatever the order in which the program has them.
    expect(commitMessage({...PLAIN, kind: 'move', moved: {to: MOVED.to, from: MOVED.from}})).toBe(`Did it\n\n${move}\n`)
    expect(commitMessage({...RESOLVE, settled: [{path: 'a.wav', kind: 'same-sample'}]}))
        .toBe(commitMessage({...RESOLVE, settled: [{kind: 'same-sample', path: 'a.wav'}]}))
})
