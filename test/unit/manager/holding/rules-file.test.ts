import {parseRules, serializeRules} from "@/manager/holding/rules-file"
import {hold, release} from "./rule-fixtures"

const MACHINE = '0f8fad5b-d9cb-469f-a165-70867728950e'

it('has one line for each rule', () => {
    const rules = [release(''), hold('Drums'), release('Drums/Old')]
    const text = 'release ""\nhold "Drums"\nrelease "Drums/Old"\n'
    expect(serializeRules(rules)).toBe(text)
    expect(parseRules(MACHINE, text)).toEqual(rules)
})

it.each(['a "b" \\', ' blank ', 'tab\there', 'line\u2028separator', 'return\rhere', 'Caf\u00e9', '\ud83e\udd41'])(
    'gives back the folder %j', folder =>
        expect(parseRules(MACHINE, serializeRules([release(folder)]))).toEqual([release(folder)]))

it.each([
    ['nothing', ''],
    ['an empty line', '\n'],
    ['another order', 'release "Drums"\nrelease "Bass"\n'],
    ['a rule twice', 'release "Drums"\nrelease "Drums"\n'],
    ['two rules for one folder in other letters', 'release "Drums"\nrelease "drums"\n'],
    ['both rules for one folder', 'hold "Drums"\nrelease "Drums"\n'],
    ['a rule that changes nothing', 'hold "Drums"\n'],
    ['a rule that changes nothing given another', 'release "Drums"\nrelease "Drums/Old"\n'],
    ['no last line break', 'release "Drums"'],
    ['one line break too many', 'release "Drums"\n\n'],
    ['other line breaks', 'release "Drums"\r\n'],
    ['another form of Unicode', 'release "Cafe\u0301"\n'],
    ['a letter written as its number', 'release "\\u0044rums"\n'],
    ['another word', 'drop "Drums"\n'],
    ['a capital', 'Release "Drums"\n'],
    ['two blanks', 'release  "Drums"\n'],
    ['no quotes', 'release Drums\n'],
    ['a quote that is not closed', 'release "Drums\n'],
    ['a quote within the name', 'release "a"b"\n'],
    ['a number', 'release 1\n'],
    ['a path that leads outside', 'release "../Drums"\n'],
    ['a path that begins at the root', 'release "/Drums"\n'],
    ['a slash at the end', 'release "Drums/"\n'],
    ['a line break in a name', 'release "a\\nb"\n'],
    ['half a character', 'release "\\ud800"\n'],
    ['a mark at the beginning', '\ufeffrelease "Drums"\n'],
])('refuses %s, and names the machine', (_, text) => {
    expect(() => parseRules(MACHINE, text)).toThrow(expect.objectContaining({
        code: 'BAD_RECORD', details: [MACHINE], message: expect.stringContaining(MACHINE),
    }))
})
