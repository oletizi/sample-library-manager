import {diskNames} from "@/manager/projection-planner"

const nfc = 'Café'.normalize('NFC')
const nfd = 'Café'.normalize('NFD')

// Checked here because macOS finds a folder under either form, so only Linux would show a second one.
test('a new file goes into the folder that exists, in the Unicode form it has', () => {
    const nameOf = diskNames([nfd, `${nfd}/${nfd}`])
    expect(nameOf(`${nfc}/a.wav`)).toEqual({path: `${nfc}/a.wav`, name: `${nfd}/a.wav`})
    expect(nameOf(`${nfc}/${nfc}/new/a.wav`).name).toBe(`${nfd}/${nfd}/new/a.wav`)
    expect(nameOf(`Other/${nfc}.wav`).name).toBe(`Other/${nfc}.wav`)
})

test('of two folders with one NFC name, the one in NFC is used', () => {
    expect(diskNames([nfd, nfc])(`${nfc}/a.wav`).name).toBe(`${nfc}/a.wav`)
    expect(diskNames([nfc, nfd])(`${nfc}/a.wav`).name).toBe(`${nfc}/a.wav`)
})
