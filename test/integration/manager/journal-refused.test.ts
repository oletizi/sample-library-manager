/** What is said when the journal of another machine is refused, so that its owner knows what to do. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {ManagerError} from "@/manager/errors"
import {SampleLibrary} from "@/manager/sample-library"
import {carryOut, createLibraryLab, LibraryLab, refusal} from "./library-lab"
import {createTwin, expectBoth, journalOf, machineOf, mergeOnly, pull} from "./twin-lab"

const FILES = {'kick.wav': 'kick', 'pad.wav': 'pad'}

let ours: LibraryLab
let theirs: LibraryLab
let library: SampleLibrary
let other: SampleLibrary

beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours, 'laptop')
    library = await ours.open()
    other = await theirs.open()
})
afterEach(() => {
    ours.cleanUp()
    theirs.cleanUp()
})

/** Where every branch and every machine is. Git may keep objects that nothing leads to. */
const refs = (): string => execFileSync('git', [`--git-dir=${journalOf(ours)}`, 'for-each-ref']).toString()

/** The error, after which nothing of ours is altered. */
async function refusedPull(): Promise<ManagerError> {
    const before = [await library.status(), refs(), ours.snapshot()]
    const error = await refusal(mergeOnly(ours, theirs))
    expect([await library.status(), refs(), ours.snapshot()]).toEqual(before)
    expect(error.code).toBe('JOURNAL_REFUSED')
    expect(error.message).toContain('nothing was changed here')
    return error
}

/** Puts a change on the branch of a journal that the program would not make. */
function commitRaw(lab: LibraryLab, file: string, text: string): void {
    const data = (value: string): string => `data ${Buffer.byteLength(value)}\n${value}\n`
    const meta = JSON.stringify({version: 1, kind: 'edit', machine: machineOf(lab), summary: 'raw'})
    execFileSync('git', [`--git-dir=${journalOf(lab)}`, 'fast-import', '--quiet', '--done'], {
        input: `commit refs/heads/main\ncommitter laptop <x@machine.invalid> 0 +0000\n${data(`raw\n\n${meta}\n`)}`
            + `from refs/heads/main^0\nM 100644 inline ${file}\n${data(text)}done\n`,
    })
}

it('names a machine that it knows, and what to do there', async () => {
    commitRaw(theirs, 'odd', 'x')
    // Nothing has come from it yet that tells its name.
    const unknown = await refusedPull()
    expect(unknown.message).toContain(`the machine ${machineOf(theirs)}`)
    expect(unknown.message).toContain('Run sample-library check on that machine')

    execFileSync('git', [`--git-dir=${journalOf(theirs)}`, 'update-ref', 'refs/heads/main', 'refs/heads/main^'])
    await carryOut(other, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
    await pull(ours, theirs)
    commitRaw(theirs, 'odd', 'x')
    const known = await refusedPull()
    expect(known.message).toContain('the machine "laptop"')
    expect(known.message).not.toContain(machineOf(theirs))
})

it('tells of a backup if the machine has lost changes, and what it advises works', async () => {
    const backup = path.join(theirs.root, 'backup')
    fs.cpSync(theirs.data, backup, {recursive: true})
    await carryOut(other, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
    await pull(ours, theirs)
    fs.rmSync(theirs.data, {recursive: true})
    fs.renameSync(backup, theirs.data)
    const {message} = await refusedPull()
    expect(message).toContain('perhaps it was restored from a backup')
    expect(message).toContain('merge the changes of this machine into it first')
    expect(message).not.toContain('sample-library check')

    await pull(theirs, ours)
    await carryOut(other, {kind: 'move', from: 'kick.wav', to: 'Drums/kick.wav'})
    expect(await pull(ours, theirs)).toMatchObject({merged: 'forwarded'})
    await expectBoth([ours, theirs], {'Drums/kick.wav': 'kick', 'Pads/pad.wav': 'pad'})
})

it('says that this program must be updated if a newer one wrote the journal, also if it is our own', async () => {
    commitRaw(theirs, 'format', '3\n')
    const {message} = await refusedPull()
    expect(message).toContain('newer version of this program')
    expect(message).toContain('Update this program')
    expect(message).not.toContain('sample-library check')
    expect(await refusal(theirs.open())).toMatchObject({code: 'BAD_RECORD', message: expect.stringContaining('Update this program')})
})

it('says of any other format only that it is not the right one', async () => {
    commitRaw(theirs, 'format', 'odd\n')
    expect((await refusedPull()).message).toContain('is not in format 2')
})

it('does not take our own ID for that of another machine', async () => {
    await carryOut(other, {kind: 'move', from: 'pad.wav', to: 'Pads/pad.wav'})
    const before = refs()
    for (const from of [ours, theirs]) {
        const error = await refusal(library.mergeFrom(journalOf(from), machineOf(ours)))
        expect(error).toMatchObject({code: 'JOURNAL_REFUSED', details: [machineOf(ours)]})
        expect(error.message).toContain('the ID of this machine itself')
        expect(error.message).toContain('nothing was changed here')
        // Nothing is wrong with our changes.
        expect(error.message).not.toMatch(/changes of the machine|were refused/)
        expect(error.message).not.toContain('"studio"')
    }
    expect(refs()).toEqual(before)
})

it('a folder without a journal is another matter', async () => {
    expect(await refusal(library.mergeFrom(path.join(ours.root, 'none'), machineOf(theirs)))).toMatchObject({code: 'NO_LIBRARY'})
})
