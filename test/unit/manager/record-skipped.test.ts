/** Files that other programs left, as a `record` with paths meets them. */
import {planRecord} from "@/manager/record-planner"
import {SkippedNames} from "@/manager/skipped-files"
import {LibraryPath} from "@/manager/types"
import {inputOf, sample, thrown} from "./plan-fixtures"

const settled: ReadonlySet<string> = new Set<string>()

function planWith(paths: readonly LibraryPath[], skipped: SkippedNames, unknown: readonly LibraryPath[]) {
    return planRecord({kind: 'record', paths}, {...inputOf([sample(1, 'Drums/kick.wav')], {unknown}), skipped}, path => `/lib/${path}`, settled)
}

const SKIPPED: SkippedNames = {
    files: ['kick.asd', 'Drums/kick.asd', 'Drums/Deep/Thumbs.db', 'DRUMS/Cafe\u0301/a.asd', 'Drums 2/kick.asd', 'Bass/._sub.wav', 'Art/a.asd'],
    closedFolders: ['Drums/PAResources', 'Bass/PAResources'],
}

test('tells only of those under the given paths, in whatever letter case, and not of those beside them', () => {
    const unknown = ['Drums/hat.wav', 'Bass/sub.wav', 'Drums 2/hat.wav', 'Drums/Caf\u00e9/b.wav']
    const told = (...paths: LibraryPath[]) => {
        const {metadataFiles, unreadableMetadataFolders, ingests} = planWith(paths, SKIPPED, unknown)
        return [metadataFiles, unreadableMetadataFolders, ingests.length]
    }
    expect(told('Drums')).toEqual([3, ['Drums/PAResources'], 2])
    expect(told('drums', 'Drums/hat.wav')).toEqual([3, ['Drums/PAResources'], 2])
    expect(told('Bass')).toEqual([1, ['Bass/PAResources'], 1])
    expect(told('Drums 2/hat.wav')).toEqual([0, [], 1])
    expect(told('Bass', 'Drums 2')).toEqual([2, ['Bass/PAResources'], 2])
    expect(told('Drums/CAF\u00c9', 'Bass/sub.wav')).toEqual([1, [], 2])
})

test('refuses each name that is such a file or folder, or a folder with nothing else in it, among others that are fine', () => {
    const refused = ['Drums/KICK.asd', 'Bass/PAResources', 'Art']
    expect(thrown(() => planWith(['Drums', ...refused, 'Drums/hat.wav'], SKIPPED, ['Drums/hat.wav'])))
        .toMatchObject({code: 'BAD_PATH', details: refused})
    // What is not there at all is told of when nothing else is refused.
    expect(thrown(() => planWith(['Drums', 'Art 2'], SKIPPED, []))).toMatchObject({code: 'NOT_FOUND', details: ['Art 2']})
})

test('thousands of names among a hundred thousand of them take no longer than a few', () => {
    const unknown = Array.from({length: 2_000}, (_, n) => `Folder ${n % 100}/${n}.wav`)
    const files = Array.from({length: 100_000}, (_, n) => `Folder ${n % 100}/${n}.wav.asd`)
    const started = performance.now()
    expect(planWith(unknown, {files, closedFolders: []}, unknown).ingests).toHaveLength(unknown.length)
    // It takes a fraction of a second; comparing each with each took 21 s on a fast computer.
    expect(performance.now() - started).toBeLessThan(10_000)
})
