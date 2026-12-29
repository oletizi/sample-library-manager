/** A list of what an archive has confirmed that cannot be used confirms nothing, and stops nothing. */
import fs from "node:fs"
import path from "node:path"
import {hashOf} from "../manager/sample-folder"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, SyncLab} from "./sync-lab"

jest.setTimeout(120_000)

let machines: MachineLab
let lab: SyncLab
beforeAll(async () => {
    machines = await createMachineLab()
    lab = createSyncLab(machines)
}, LAB_TIMEOUT)
afterAll(async () => {
    await machines?.cleanUp()
})

const listOf = (machine: LabMachine, archive: LabMachine): string => path.join(machine.data, 'archived', archive.id)

/** The laptop has synced with the studio, which is an archive and holds everything. */
async function synced(): Promise<{studio: LabMachine; laptop: LabMachine; file: string; old: string}> {
    const {studio, laptop} = await lab.pair()
    await (await studio.open()).setArchive(true)
    await lab.sync(laptop)
    expect((await (await laptop.open()).status()).sharing.notArchived).toEqual([])
    return {studio, laptop, file: listOf(laptop, studio), old: path.dirname(path.dirname(laptop.writeOutside('old/Drums/kick.wav', 'kick')))}
}

/** Each leaves the hash of the kick to be read, if anybody took a bad list for good as far as it goes. */
const SPOILED: readonly [string, (file: string) => void][] = [
    ['has bad content', file => fs.appendFileSync(file, 'no hash\n')],
    ['has a line that is cut off', file => fs.writeFileSync(file, `${hashOf('kick')}\n${hashOf('snare').slice(0, 20)}`)],
    ['cannot be read', file => fs.chmodSync(file, 0)],
    ['is a folder', file => {
        fs.rmSync(file)
        fs.mkdirSync(file)
        fs.writeFileSync(path.join(file, 'x'), 'x')
    }],
]

describe.each(SPOILED)('a list that %s', (_, spoil) => {
    it('status goes on, names it with what to do, and says of nothing that it is archived', async () => {
        const {laptop, file} = await synced()
        spoil(file)
        const {code, out, err} = await lab.cli(laptop, 'status')
        expect({code, err}).toEqual({code: 0, err: ''})
        expect(out).toContain(file)
        expect(out).toMatch(/could not be read.*sample-library sync/)
        const {sharing} = await (await laptop.open()).status()
        expect(sharing.notArchived).toHaveLength(3)
        expect(sharing.archivedLists).toEqual([expect.stringContaining(file)])
    })

    it('import does its work, names it with what to do, and says of nothing that it is archived', async () => {
        const {laptop, file, old} = await synced()
        laptop.writeOutside('old/new.wav', 'new')
        spoil(file)
        // The import tells how things stand before and after it.
        for (const [more, times] of [[['--dry-run'], 1], [[], 2]] as const) {
            const {code, out} = await lab.cli(laptop, 'import', old, ...more)
            expect(code).toBe(0)
            expect(out.split('The list of what an archive has confirmed')).toHaveLength(times + 1)
            expect(out).toContain(file)
            expect(out).toContain('No archive has confirmed the audio of 2 files')
            expect(out).not.toContain('An archive has confirmed')
        }
        expect(laptop.read('new.wav')).toBe('new')
    })

    it('the next sync writes it anew, and nothing is told of it any more', async () => {
        const {laptop, file} = await synced()
        spoil(file)
        expect((await lab.cli(laptop, 'sync')).code).toBe(0)
        const {sharing} = await (await laptop.open()).status()
        expect(sharing).toMatchObject({notArchived: [], archivedLists: []})
        expect(fs.readFileSync(file, 'utf8')).toContain(hashOf('kick'))
    })

    it('the archive can be forgotten', async () => {
        const {studio, laptop, file} = await synced()
        spoil(file)
        expect((await lab.cli(laptop, 'disconnect', studio.name)).code).toBe(0)
        expect(fs.existsSync(file)).toBe(false)
    })
})
