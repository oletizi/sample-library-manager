/** A file of the owner's where a merge brings a sample: both are told of, and what is advised puts both right. */
import fs from "node:fs"
import path from "node:path"
import {SampleLibrary} from "@/manager/sample-library"
import {carryOut, createLibraryLab, hashes, LibraryLab, listed, refusal} from "./library-lab"
import {createTwin, expectBoth, pull} from "./twin-lab"

const FILES = {'kick.wav': 'kick', 'pad.wav': 'pad'}

let ours: LibraryLab
let theirs: LibraryLab
let library: SampleLibrary
let other: SampleLibrary

beforeEach(async () => {
    ours = createLibraryLab()
    await ours.init(FILES)
    theirs = createTwin(ours)
    library = await ours.open()
    other = await theirs.open()
})
afterEach(() => {
    ours.cleanUp()
    theirs.cleanUp()
})

const add = (name: string, into: string) => carryOut(other, {kind: 'add', sources: [theirs.writeOutside(name, `their ${name}`)], into})

it('a file with the name of the sample', async () => {
    await add('hat.wav', 'Drums')
    ours.write('Drums/hat.wav', 'mine')
    ours.write('new.wav', 'new')
    expect(await library.status()).toMatchObject({inTheWay: [], scan: {unknown: ['new.wav', 'Drums/hat.wav']}})
    expect(await pull(ours, theirs)).toMatchObject({kept: ['Drums/hat.wav']})
    expect(await library.status()).toMatchObject({
        inTheWay: [{path: 'Drums/hat.wav', samples: ['Drums/hat.wav']}], waiting: ['Drums/hat.wav'],
        scan: {unknown: ['new.wav', 'Drums/hat.wav']},
    })
    expect(await library.plan({kind: 'record'})).toMatchObject({
        ingests: [{record: {path: 'new.wav'}}], skipped: [{path: 'Drums/hat.wav', reason: 'sample-there'}],
    })
    const refused = await refusal(library.plan({kind: 'record', paths: ['Drums/hat.wav']}))
    expect(refused).toMatchObject({code: 'PATH_TAKEN', details: ['Drums/hat.wav']})
    expect(refused.message).toContain('another name')

    // As it is advised.
    fs.renameSync(path.join(ours.folder, 'Drums/hat.wav'), path.join(ours.folder, 'Drums/my hat.wav'))
    expect(await carryOut(library, {kind: 'record', paths: ['Drums/my hat.wav', 'new.wav']})).toMatchObject({skipped: [], kept: []})
    expect(await library.status()).toMatchObject({inTheWay: [], waiting: []})
    await pull(theirs, ours)
    await expectBoth([ours, theirs], {...FILES, 'Drums/hat.wav': 'their hat.wav', 'Drums/my hat.wav': 'mine', 'new.wav': 'new'})
})

it.each([
    ['a file where the samples need a folder', 'Drums', ['Drums/a.wav', 'Drums/b.wav'],
        async () => {
            await add('a.wav', 'Drums')
            await add('b.wav', 'Drums')
        }],
    ['a folder that has the name of the sample', 'Drums/my.wav', ['Drums'], () => add('Drums', '')],
] as const)('%s', async (_, file, samples, bring) => {
    await bring()
    ours.write(file, 'mine')
    await pull(ours, theirs)
    expect(await library.status()).toMatchObject({inTheWay: [{path: file, samples}], waiting: samples, scan: {unknown: [file]}})
    fs.renameSync(path.join(ours.folder, 'Drums'), path.join(ours.folder, 'Mine'))
    expect(await carryOut(library, {kind: 'record'})).toMatchObject({kept: [], skipped: []})
    expect(await library.status()).toMatchObject({inTheWay: [], waiting: [], scan: {unknown: []}})
    expect(await listed(library)).toEqual(hashes(ours.snapshot()))
    expect(ours.snapshot()).toMatchObject({[file.replace('Drums', 'Mine')]: 'mine'})
})
