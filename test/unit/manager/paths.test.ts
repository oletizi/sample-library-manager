import {findClashes, isUnder, pathKey, rebase, toLibraryPath} from "@/manager/paths"
import {SampleRecord} from "@/manager/types"

function rec(path: string, overrides: Partial<SampleRecord> = {}): SampleRecord {
    return {
        id: '00000000-0000-0000-0000-000000000000',
        path,
        content: {hash: 'a'.repeat(64), size: 12},
        deleted: false,
        ...overrides,
    }
}

const badPath = expect.objectContaining({code: 'BAD_PATH'})

describe('toLibraryPath', () => {
    test.each(['', '/a', 'a//b', './a', 'a/../b', 'a/', 'a\nb', 'a\0b', '.DS_Store', 'x/.DS_Store',
        '.', '..', '.DS_Store/x', 'a/./b', 'a\ud800b'])('refuses %j', p =>
        expect(() => toLibraryPath(p)).toThrow(badPath))

    test.each([
        ['plain letters', 'a'.repeat(255), 'a'.repeat(256)],
        // Three bytes each when they are taken apart, as some disks keep them, though two as they are written.
        ['letters with accents', '\u00e9'.repeat(85), '\u00e9'.repeat(86)],
        ['another script', '\u4f60'.repeat(85), '\u4f60'.repeat(86)],
    ])('takes names of up to 255 bytes: %s', (_, longest, tooLong) => {
        expect(toLibraryPath(`${longest}/${longest}/${longest}`)).toHaveLength(3 * longest.length + 2)
        for (const name of [tooLong, `${tooLong}/k.wav`, `Drums/${tooLong}`]) {
            expect(() => toLibraryPath(name)).toThrow(badPath)
            expect(() => toLibraryPath(name)).toThrow(/too long/)
        }
    })

    test('stores one Unicode form', () => expect(toLibraryPath('Cafe\u0301/k.wav')).toBe('Caf\u00e9/k.wav'))

    test.each(['-kick.wav', ' a "b" .wav ', "it's.wav", '\ud83e\udd41/k.wav', '..a', '.hidden'])('keeps %j', p =>
        expect(toLibraryPath(p)).toBe(p))
})

test('pathKey ignores letter case and Unicode form', () => {
    expect(pathKey('Cafe\u0301/K.wav')).toBe(pathKey('CAF\u00c9/k.WAV'))
})

test('pathKey treats as equal what APFS does, beyond lower case', () => {
    expect(pathKey('stra\u00dfe.wav')).toBe(pathKey('STRASSE.wav'))
    expect(pathKey('\u03bf\u03b4\u03bf\u03c2')).toBe(pathKey('\u039f\u0394\u039f\u03a3'))
    expect(pathKey('\u03bf\u03b4\u03bf\u03c2')).toBe(pathKey('\u03bf\u03b4\u03bf\u03c3'))
    expect(pathKey('strase')).not.toBe(pathKey('strasse'))
    // The key of a part is a part of the key, whatever letter follows.
    expect(pathKey('\u039f\u0394\u039f\u03a3.wav').startsWith(pathKey('\u039f\u0394\u039f\u03a3'))).toBe(true)
})

test('isUnder covers the folder itself and everything below it', () => {
    expect(isUnder('Drums', 'Drums')).toBe(true)
    expect(isUnder('Drums/a/k.wav', 'drums')).toBe(true)
    expect(isUnder('Drums 2/k.wav', 'Drums')).toBe(false)
    expect(isUnder('Drums', 'Drums/k.wav')).toBe(false)
    expect(isUnder('anything', '')).toBe(true)
})

describe('rebase', () => {
    test('keeps the spelling of the remainder', () =>
        expect(rebase('Drums/Kicks/K1.wav', 'drums', 'Perc')).toBe('Perc/Kicks/K1.wav'))

    test('moves a path itself', () => expect(rebase('a/k.wav', 'A/K.wav', 'b.wav')).toBe('b.wav'))

    test('moves to and from the top level', () => {
        expect(rebase('a/k.wav', 'a', '')).toBe('k.wav')
        expect(rebase('a/k.wav', '', 'b')).toBe('b/a/k.wav')
    })

    test('splits by folder when lower-casing changes the length', () =>
        expect(rebase('\u0130/K.wav', '\u0130', 'b')).toBe('b/K.wav'))

    test('refuses a path outside the folder', () => expect(() => rebase('ab/k.wav', 'a', 'b')).toThrow(badPath))

    test('refuses a name that becomes too long', () => {
        expect(() => rebase('a/k.wav', 'a', 'x'.repeat(256))).toThrow(badPath)
    })

    test('refuses an empty result', () => expect(() => rebase('a', 'a', '')).toThrow(badPath))
})

describe('findClashes', () => {
    test('finds case clashes and file/folder clashes, ignoring deleted', () => {
        expect(findClashes([rec('Kick.wav'), rec('kick.wav')])).toHaveLength(1)
        expect(findClashes([rec('a'), rec('a/b.wav')])).toHaveLength(1)
        expect(findClashes([rec('a.wav'), rec('a.wav', {deleted: true})])).toEqual([])
    })

    test('lists the clashing paths as recorded', () => {
        expect(findClashes([rec('Kick.wav'), rec('kick.wav'), rec('snare.wav')]))
            .toEqual([['Kick.wav', 'kick.wav']])
    })

    test('finds a file that is a folder at any depth, in any letter case', () => {
        expect(findClashes([rec('X/A/b/c/d.wav'), rec('x/a'), rec('x/ab')]))
            .toEqual([['x/a', 'X/A/b/c/d.wav']])
    })

    test('finds nothing among distinct paths', () => {
        expect(findClashes([rec('a/b.wav'), rec('a/c.wav'), rec('ab')])).toEqual([])
    })

    test('handles a library of 260,000 records', () => {
        const records = Array.from({length: 260000}, (_, i) => rec(`bank ${i % 100}/kit/${i}.wav`))
        records.push(rec('BANK 0/kit/0.wav'))
        expect(findClashes(records)).toEqual([['bank 0/kit/0.wav', 'BANK 0/kit/0.wav']])
    })
})
