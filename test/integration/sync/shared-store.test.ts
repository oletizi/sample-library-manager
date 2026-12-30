/** Two libraries on one computer whose stores are one folder. What one of them has is all that both have, so it proves nothing. */
import fs from "node:fs"
import path from "node:path"
import {markFor} from "@/manager/sync/store-mark"
import {release} from "../manager/holding-lab"
import {runner, refusal} from "../manager/library-lab"
import {openParts} from "@/manager/library-parts"
import {readToConfirm} from "@/manager/sync/confirming"
import {contentOf, withProgram} from "./audio-lab"
import {amountOf, marksIn, NONE, setArchive, storedOf, syncAgreed, withArchive, withoutDrums} from "./leaving-lab"
import {createMachineLab, LAB_TIMEOUT, LabMachine, MachineLab} from "./machine-lab"
import {createSyncLab, doOn, outcomeOf, SyncLab} from "./sync-lab"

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

const ALL = ['kick', 'snare', 'sub']
const BOTH = amountOf('kick', 'snare')
const NAMES = ['Drums/kick.wav', 'Drums/snare.wav']

const storeOf = (machine: LabMachine): string => path.join(machine.data, 'store')

/** Has one machine use the store of another in the place of its own. */
function shareStore(machine: LabMachine, of: LabMachine): void {
    fs.renameSync(storeOf(machine), path.join(machine.root, 'store of its own'))
    fs.symlinkSync(storeOf(of), storeOf(machine))
}

it.each(['the archive', 'the machine that asks'])('if the store of %s is a link to the other one, nothing goes, and the owner is told', async which => {
    const {studio, laptop} = await withoutDrums(lab)
    const [from, to] = which === 'the archive' ? [studio, laptop] : [laptop, studio]
    shareStore(from, to)
    const report = await syncAgreed(lab, laptop)
    expect(report).toMatchObject({released: NONE, stillLeaving: BOTH, notConfirmed: NAMES, notRemoved: []})
    expect(outcomeOf(report, studio)).toMatchObject({delivered: true, problem: expect.stringContaining('use one store folder')})
    const {code, out} = await lab.cli(laptop, 'sync')
    expect([code, out]).toEqual([4, expect.stringContaining(storeOf(laptop))])
    expect([storedOf(laptop, ...ALL), storedOf(studio, ...ALL), marksIn(laptop)]).toEqual([ALL, ALL, []])
})

it.each(['first', 'last'])('if one of two archives shares the store, and is asked %s, nothing goes, though the other one has it all', async order => {
    const {studio, laptop} = await withoutDrums(lab)
    const attic = lab.twin(studio, 'attic')
    await setArchive(attic, true)
    await lab.connect(laptop, attic)
    const [sharing, sound] = order === 'first' ? [studio, attic] : [attic, studio]
    shareStore(sharing, laptop)
    // It would be gone from the one that shares it too.
    const report = await syncAgreed(lab, laptop)
    expect(report).toMatchObject({released: NONE, stillLeaving: BOTH, notRemoved: []})
    expect(report.machines.map(({address}) => address)).toEqual([studio.name, attic.name])
    expect(outcomeOf(report, sharing).problem).toMatch(/use one store folder.*no stored audio was removed/)
    expect(outcomeOf(report, sound).problem).toBeNull()
    for (const machine of [laptop, studio, attic]) {
        expect(storedOf(machine, ...ALL)).toEqual(ALL)
    }
    expect((await lab.cli(laptop, 'sync')).code).toBe(4)

    // One that cannot be reached does not stop the other.
    fs.renameSync(sharing.peer.program, `${sharing.peer.program}.away`)
    expect(await syncAgreed(lab, laptop)).toMatchObject({released: BOTH, stillLeaving: NONE})
})

it('a store that comes to be shared while the archive reads proves nothing either', async () => {
    const {studio, laptop} = await withArchive(lab)
    const {layout, store} = await openParts(studio.folder, runner, () => new Date())
    const mark = markFor(laptop.id)
    const {sharesStore, sound} = await readToConfirm(layout, {
        ...store,
        async confirm(hashes) {
            const read = await store.confirm(hashes)
            fs.writeFileSync(path.join(storeOf(studio), mark), '')
            return read
        },
    }, [contentOf('kick')], mark)
    expect([sharesStore, sound]).toEqual([true, []])
})

describe('the file that shows it', () => {
    it('is gone after a sync, and after a question that failed', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        const seen = path.join(machines.sshLab.home, `seen-${studio.name}`)
        await lab.connect(laptop, withProgram(machines, studio, `failing-${studio.name}`,
            `if [ "$2" = confirm ]; then ls -A '${storeOf(laptop).replaceAll("'", "'\\''")}' > '${seen}'; exit 1; fi`, 'exec $real "$@"'))
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: NONE, stillLeaving: BOTH})
        expect(fs.readFileSync(seen, 'utf8')).toMatch(new RegExp(`^\\.asking-${laptop.id}-[0-9a-f-]{36}$`, 'm'))
        expect(marksIn(laptop)).toEqual([])
        await lab.connect(laptop, studio)
        expect(await syncAgreed(lab, laptop)).toMatchObject({released: BOTH})
        expect(marksIn(laptop)).toEqual([])
    })

    it('if one was left by a kill, disturbs nothing, and the next sync clears it, but never one of another machine', async () => {
        const {studio, laptop} = await withArchive(lab)
        const [own, other] = [markFor(laptop.id), markFor(studio.id)]
        // Names that only begin like it are not ours to remove.
        const [longer, inside] = [`${own}.wav`, `${own}0`]
        for (const name of [own, other, longer, inside]) {
            fs.writeFileSync(path.join(storeOf(laptop), name), '')
        }
        const {store} = await openParts(laptop.folder, runner, () => new Date())
        expect((await store.list()).size).toBe(3)
        expect((await (await laptop.open()).check()).ok).toBe(true)
        await syncAgreed(lab, laptop)
        const left = fs.readdirSync(storeOf(laptop)).filter(name => name.startsWith('.')).sort()
        expect(left).toEqual([other, longer, inside].sort())
    })

    it('if it is gone when the answer comes, nothing counts as confirmed, and why is told', async () => {
        const {studio, laptop} = await withoutDrums(lab)
        const folder = storeOf(laptop).replaceAll("'", "'\\''")
        await lab.connect(laptop, withProgram(machines, studio, `clearing-${studio.name}`,
            `[ "$2" = confirm ] && rm '${folder}'/.asking-*`, 'exec $real "$@"'))
        const report = await syncAgreed(lab, laptop)
        expect(report).toMatchObject({released: NONE, stillLeaving: BOTH, notConfirmed: []})
        expect(report.notRemoved).toEqual(NAMES.map(name => ({path: name, reason: expect.stringContaining('was removed while')})))
    })

    it('if it cannot be made, nothing is asked for, and the sync tells why and what stays', async () => {
        const {laptop} = await withArchive(lab)
        await doOn(laptop, release('Drums'))
        fs.chmodSync(storeOf(laptop), 0o555)
        try {
            const report = await syncAgreed(lab, laptop)
            expect(report).toMatchObject({released: NONE, stillLeaving: BOTH, notConfirmed: [], machines: [{delivered: true, problem: null}]})
            expect(report.notRemoved).toEqual(NAMES.map(name => ({path: name, reason: expect.stringContaining('EACCES')})))
        } finally {
            fs.chmodSync(storeOf(laptop), 0o755)
        }
    })

    it.each(['', '.', '..', '../store', '/etc/passwd', 'store/..', '.asking-', '.damaged-1'])('a name like %j is refused by an archive', async name => {
        const {studio, laptop} = await withArchive(lab)
        const link = machines.link(laptop, studio)
        for (const mark of [name, `${markFor(laptop.id)}${name === '' ? '\n' : `/${name}`}`, `${name}/${markFor(laptop.id)}`, markFor(studio.id)]) {
            expect(await refusal(link.confirm([contentOf('kick')], mark))).toMatchObject({code: 'PEER_FAILED', message: expect.stringContaining('mark')})
        }
    })
})
