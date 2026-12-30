/** What status says to type about a file that is where a sample belongs names that file, however alike the names are. */
import {inTheWayGroup} from "@/cli/in-the-way-lines"
import {FolderScan} from "@/manager/folder-scanner"

const NOTHING: FolderScan = {missing: [], edited: [], unknown: [], unsupported: [], unreadable: [], unjudged: []}

function moved(path: string, sample: string): string | undefined {
    const lines = inTheWayGroup('/lib', [{path, samples: [sample]}], {...NOTHING, unknown: [path]})
    return lines.map(line => line.trim()).find(line => line.startsWith('mv -i '))?.split(' ')[2]
}

it.each([
    // On a disk that tells the two apart, the sample's own file is there too.
    ['a name that differs only in case', 'Drums/twin.wav', 'Drums/Twin.wav', '/lib/Drums/twin.wav'],
    ['a folder that differs only in case', 'drums/twin.wav', 'Drums/twin.wav', '/lib/drums/twin.wav'],
    ['the same name', 'Drums/twin.wav', 'Drums/twin.wav', '/lib/Drums/twin.wav'],
    ['a file where the sample needs a folder', 'Drums', 'Drums/twin.wav', '/lib/Drums'],
    ['a folder where the sample needs its name', 'Drums/kick/a.wav', 'Drums/kick', '/lib/Drums/kick'],
    ['such a folder that differs in case, as it is on the disk', 'Drums/KICK/a.wav', 'Drums/kick', '/lib/Drums/KICK'],
])('%s', (_, file, sample, expected) => {
    expect(moved(file, sample)).toBe(expected)
})

it('goes for the files of other programs too', () => {
    expect(moved('Drums/thumbs.db', 'Drums/Thumbs.db')).toBe('/lib/Drums/thumbs.db')
})
