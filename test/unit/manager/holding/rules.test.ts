import {isHeld, onlyHeld, withHeld} from "@/manager/holding/rules"
import {hold, release} from "./rule-fixtures"

it('without rules everything is held', () => {
    expect(['k.wav', 'Drums/a.wav', 'Drums'].map(path => isHeld([], path))).toEqual([true, true, true])
})

it('the longest folder counts, whatever the letter case', () => {
    const rules = [release(''), hold('Drums'), release('Drums/Old')]
    expect(['Bass/a.wav', 'Drums/a.wav', 'drums/OLD/a.wav', 'Drums/Older/a.wav'].map(path => isHeld(rules, path)))
        .toEqual([false, true, false, true])
})

it('a rule counts for the folder itself, and a rule for everything also for what is in no folder', () => {
    expect(isHeld([release('Drums')], 'Drums')).toBe(false)
    expect(isHeld([release('')], 'k.wav')).toBe(false)
    expect(isHeld([release('')], '')).toBe(false)
})

it('a rule for a folder replaces those below it, and none is kept that changes nothing', () => {
    expect(withHeld([hold('Drums/Old'), release('Drums')], ['Drums'], true)).toEqual([])
    expect(withHeld([], ['Drums', 'Drums/Old'], false)).toEqual([release('Drums')])
    expect(withHeld([], ['Drums/Old', 'Drums'], false)).toEqual([release('Drums')])
})

it('a rule that says what is so already changes nothing', () => {
    expect(withHeld([], ['Drums'], true)).toEqual([])
    expect(withHeld([release('')], ['Drums'], false)).toEqual([release('')])
})

it('a rule within a folder with another one is kept, and the other rules stay', () => {
    expect(withHeld([release('Bass'), release('Drums')], ['Drums/New'], true))
        .toEqual([release('Bass'), release('Drums'), hold('Drums/New')])
})

it('a rule replaces one for the same folder in other letters, also below it', () => {
    expect(withHeld([release('Drums')], ['DRUMS'], true)).toEqual([])
    expect(withHeld([release('Drums/Old')], ['drums'], false)).toEqual([release('drums')])
})

it('a rule for the whole library replaces all others', () => {
    expect(withHeld([release('Bass'), release('Drums')], [''], false)).toEqual([release('')])
    expect(withHeld([release(''), hold('Drums')], [''], true)).toEqual([])
})

it('rules are sorted as plain strings, also where a folder then comes after one within it', () => {
    expect(withHeld([release('a')], ['A/x'], true)).toEqual([hold('A/x'), release('a')])
})

it('only some folders', () => {
    expect(onlyHeld(['Drums', 'Bass'])).toEqual([release(''), hold('Bass'), hold('Drums')])
    expect(onlyHeld(['Drums/Old', 'Drums'])).toEqual([release(''), hold('Drums')])
})

it('only the whole library is no rule at all', () => expect(onlyHeld([''])).toEqual([]))
