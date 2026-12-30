import {followMoves} from "@/manager/holding/follow"
import {hold, release} from "./rule-fixtures"

it('follows a folder, and one above it', () => {
    expect(followMoves([release('Drums')], [{from: 'Drums', to: 'Kits'}], ['Kits/a.wav'])).toEqual([release('Kits')])
    expect(followMoves([release('Drums/Old')], [{from: 'Drums', to: 'Kits'}], ['Kits/Old/a.wav'])).toEqual([release('Kits/Old')])
})

it('follows a held folder in the same way, and leaves the rule for the whole library', () => {
    expect(followMoves([release(''), hold('Drums/New')], [{from: 'Drums', to: 'Kits'}], ['Kits/New/a.wav']))
        .toEqual([release(''), hold('Kits/New')])
})

it('leaves the rule of a folder from which only a part was moved', () => {
    const moves = [{from: 'Drums/Old', to: 'Archive/Old'}]
    const live = ['Archive/Old/a.wav', 'Drums/b.wav']
    expect(followMoves([release('Drums')], moves, live)).toEqual([release('Drums')])
    expect(followMoves([release(''), hold('Drums')], moves, live)).toEqual([release(''), hold('Drums')])
})

it('leaves the rule of a folder whose name only begins like the one that was moved', () => {
    expect(followMoves([release('Drums 2')], [{from: 'Drums', to: 'Kits'}], ['Drums 2/a.wav'])).toEqual([release('Drums 2')])
})

it('follows several moves, each from where the one before it led', () => {
    const moves = [{from: 'A', to: 'B'}, {from: 'B', to: 'C/B'}, {from: 'C', to: 'D'}]
    expect(followMoves([release('A')], moves, ['D/B/x.wav'])).toEqual([release('D/B')])
    expect(followMoves([release(''), hold('A')], moves, ['D/B/x.wav'])).toEqual([release(''), hold('D/B')])
})

it('two places after moves that knew nothing of each other: both are held', () => {
    expect(followMoves([release(''), hold('A')], [{from: 'A', to: 'B'}, {from: 'A', to: 'C'}], ['C/x.wav', 'B/y.wav']))
        .toEqual([release(''), hold('B'), hold('C')])
})

it('the same for a released folder: only the first of the two places is released', () => {
    const live = ['C/x.wav', 'B/y.wav']
    expect(followMoves([release('A')], [{from: 'A', to: 'B'}, {from: 'A', to: 'C'}], live)).toEqual([release('B')])
    expect(followMoves([release('A')], [{from: 'A', to: 'C'}, {from: 'A', to: 'B'}], live)).toEqual([release('C')])
})

it('a released folder was moved, and a new one with its old name is moved too: the rule stays with the first one', () => {
    const live = ['B/old.wav', 'C/new.wav']
    expect(followMoves([release('A')], [{from: 'A', to: 'B'}, {from: 'A', to: 'C'}], live)).toEqual([release('B')])
    // The same for a folder within the one that is moved.
    expect(followMoves([release('A/x')], [{from: 'A', to: 'B'}, {from: 'A', to: 'C'}], ['B/x/old.wav', 'C/x/new.wav']))
        .toEqual([release('B/x')])
})

it('a released folder is followed along a chain of moves, and back to its old name', () => {
    expect(followMoves([release('A')], [{from: 'A', to: 'B'}, {from: 'B', to: 'C'}], ['C/x.wav'])).toEqual([release('C')])
    expect(followMoves([release('A')], [{from: 'A', to: 'B'}, {from: 'B', to: 'A'}], ['A/x.wav'])).toEqual([release('A')])
    // Back at its old name, it is moved from there again.
    expect(followMoves([release('A')], [{from: 'A', to: 'B'}, {from: 'B', to: 'A'}, {from: 'A', to: 'C'}], ['C/x.wav']))
        .toEqual([release('C')])
})

it('a held folder without live samples is held at its last place', () => {
    const moves = [{from: 'A', to: 'B'}, {from: 'B', to: 'C'}]
    expect(followMoves([release(''), hold('A')], moves, ['Other/x.wav'])).toEqual([release(''), hold('C')])
})

it('both places are held if an undo of the move could not take every sample back', () => {
    expect(followMoves([release(''), hold('A')], [{from: 'A', to: 'B'}, {from: 'B', to: 'A'}], ['a/x.wav', 'b/y.wav']))
        .toEqual([release(''), hold('A'), hold('B')])
})

it('a move there and back gives the rules as they were', () => {
    const moves = [{from: 'A', to: 'B'}, {from: 'B', to: 'A'}]
    for (const rules of [[release('A')], [release(''), hold('A')], [release('A'), hold('A/x')]]) {
        expect(followMoves(rules, moves, ['A/x/k.wav', 'A/k.wav'])).toEqual(rules)
    }
})

it('compares by letters, not by their case, and takes a new case', () => {
    expect(followMoves([release('drums/Old')], [{from: 'Drums', to: 'Kits'}], ['Kits/Old/a.wav'])).toEqual([release('Kits/Old')])
    const moves = [{from: 'drums', to: 'Drums'}]
    expect(followMoves([release('drums')], moves, ['Drums/a.wav'])).toEqual([release('Drums')])
    expect(followMoves([release(''), hold('drums')], moves, ['Drums/a.wav'])).toEqual([release(''), hold('Drums')])
})

it('two rules that end at one folder: held wins', () => {
    const rules = [release(''), hold('A'), hold('Z'), release('Z/B')]
    const live = ['C/x.wav', 'Z/z.wav']
    // In either letters: which of the two sorts first must not matter.
    expect(followMoves(rules, [{from: 'A', to: 'C'}, {from: 'Z/B', to: 'c'}], live)).toEqual([release(''), hold('C'), hold('Z')])
    expect(followMoves(rules, [{from: 'A', to: 'c'}, {from: 'Z/B', to: 'C'}], live)).toEqual([release(''), hold('Z'), hold('c')])
})

it('a released folder counts at its new name only, also if a held one has taken its old name since', () => {
    const rules = [release('A'), release('Z'), hold('Z/H')]
    const moves = [{from: 'A', to: 'B'}, {from: 'Z/H', to: 'A'}]
    expect(followMoves(rules, moves, ['A/x.wav'])).toEqual([release('B'), release('Z')])
})

it('a released folder that ends at a folder with samples of its own releases those too', () => {
    const live = ['B/a.wav', 'B/own.wav']
    expect(followMoves([release('A')], [{from: 'A', to: 'B'}], live)).toEqual([release('B')])
})

it('that folder stays held if it has a rule of its own, from when it lay in a released one', () => {
    const rules = [release('A'), release('P'), hold('P/B')]
    const moves = [{from: 'P/B', to: 'B'}, {from: 'A', to: 'B'}]
    for (const order of [moves, [...moves].reverse()]) {
        expect(followMoves(rules, order, ['B/a.wav', 'B/own.wav'])).toEqual([release('P')])
    }
})

it('a folder moved into a released one needs no rule of its own, and a held one gets it', () => {
    const live = ['Old/A/x.wav']
    const moves = [{from: 'A', to: 'Old/A'}]
    expect(followMoves([release('A'), release('Old')], moves, live)).toEqual([release('Old')])
    expect(followMoves([release(''), hold('A')], moves, live)).toEqual([release(''), hold('Old/A')])
})
