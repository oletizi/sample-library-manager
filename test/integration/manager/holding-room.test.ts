/** A disk where copies do not share their blocks: what a change puts into the folder has to fit, before it is recorded. */
import fs from "node:fs"
import path from "node:path"
import {CommandRunner} from "@/manager/process"
import {SampleLibrary} from "@/manager/sample-library"
import {Operation} from "@/manager/types"
import {hold, holdOnly, release} from "./holding-lab"
import {forget} from "./import-lab"
import {carryOut, createLibraryLab, LibraryLab, refusal, runner} from "./library-lab"

const GIB = 1024 ** 3
const having = (more: number) => ({freeBytes: async () => GIB + more})
const FILES = {'Drums/kick.wav': 'k'.repeat(100), 'Drums/snare.wav': 's'.repeat(50), 'Bass/sub.wav': 'b'.repeat(30)}
const {'Bass/sub.wav': sub, ...DRUMS} = FILES

let lab: LibraryLab
let library: SampleLibrary
beforeEach(async () => {
    lab = createLibraryLab()
    library = await lab.init(FILES)
    setSharing(false)
})
afterEach(() => lab.cleanUp())

function setSharing(sharesBlocks: boolean): void {
    const file = path.join(lab.data, 'machine.json')
    fs.writeFileSync(file, `${JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), sharesBlocks})}\n`)
}

/** Refused with one byte less, with nothing changed, and done with just enough. */
async function expectNeeds(bytes: number, operation: Operation): Promise<string> {
    const [files, {head}] = [lab.snapshot(), await library.status()]
    const {code, message} = await refusal(carryOut(await lab.open(having(bytes - 1)), operation))
    expect({code, message}).toEqual({code: 'NO_SPACE', message: expect.stringContaining(`${bytes} bytes`)})
    expect(message).toContain('1.1 GB are free')
    expect(lab.snapshot()).toEqual(files)
    expect(await library.status()).toMatchObject({head, pending: false})
    expect(await carryOut(await lab.open(having(bytes)), operation)).toMatchObject({kept: [], missing: []})
    return message
}

it('a hold that does not fit is refused before it is recorded, and what reverses or avoids it still works', async () => {
    await carryOut(library, release('Drums', 'Bass'))
    expect(await refusal(carryOut(await lab.open(having(149)), hold('Drums')))).toMatchObject({code: 'NO_SPACE'})
    const full = await lab.open(having(-GIB))
    await carryOut(full, {kind: 'move', from: 'Drums/kick.wav', to: 'Drums/boom.wav'})
    await carryOut(full, {kind: 'move', from: 'Drums/boom.wav', to: 'Drums/kick.wav'})
    await expectNeeds(150, hold('Drums'))
    expect(lab.snapshot()).toEqual(DRUMS)
    await carryOut(full, release('Drums'))
    expect(lab.snapshot()).toEqual({})
})

it('nothing is counted where copies share their blocks', async () => {
    await carryOut(library, release('Drums'))
    setSharing(true)
    const isSharing = (arg: string): boolean => arg === '-c' || arg === '--reflink=always'
    let shared = 0
    // The disk of the test need not be able to share, so what is asked for as shared is copied in full.
    const copying: CommandRunner = {
        run: async (command, args, options) => {
            if (path.basename(command) !== 'cp' || !args.some(isSharing)) {
                return runner.run(command, args, options)
            }
            shared++
            return runner.run(command, args.filter(arg => !isSharing(arg)), options)
        },
    }
    await carryOut(await lab.open({...having(-GIB), runner: copying}), hold('Drums'))
    expect(lab.snapshot()).toEqual(FILES)
    expect(shared).toBeGreaterThan(0)
})

it('only audio that the store has is counted, and no file that is there already', async () => {
    await carryOut(library, release('Drums'))
    forget(lab, FILES['Drums/kick.wav'])
    lab.write('Drums/snare.wav', FILES['Drums/snare.wav'])
    expect(await carryOut(await lab.open(having(-GIB)), hold('Drums'))).toMatchObject({missing: ['Drums/kick.wav'], kept: []})
    expect(lab.snapshot()).toEqual({'Drums/snare.wav': FILES['Drums/snare.wav'], 'Bass/sub.wav': sub})
})

it('files that the owner removed come back by it, and are counted too', async () => {
    await carryOut(library, release('Drums'))
    lab.remove('Bass/sub.wav')
    await expectNeeds(180, hold('Drums'))
    expect(lab.snapshot()).toEqual(FILES)
})

it('what leaves does not make room, as it goes last, and the message says so', async () => {
    await carryOut(library, release('Drums'))
    expect(await expectNeeds(150, holdOnly('Drums'))).toContain('only after')
    expect(lab.snapshot()).toEqual(DRUMS)
})

it('the same goes for an undo, and for a move out of a released folder', async () => {
    const {change} = await carryOut(library, {kind: 'delete', path: 'Drums'})
    await expectNeeds(150, {kind: 'undo', change})
    expect(lab.snapshot()).toEqual(FILES)
    await carryOut(library, release('Drums'))
    await expectNeeds(100, {kind: 'move', from: 'Drums/kick.wav', to: 'Bass/kick.wav'})
    expect(lab.snapshot()).toEqual({'Bass/kick.wav': FILES['Drums/kick.wav'], 'Bass/sub.wav': sub})
})
