/** What status says when the library changes under it. */
import {CommandRunner} from "@/manager/process"
import {carryOut, createLibraryLab, LibraryLab, refusal, runner} from "./library-lab"

let lab: LibraryLab
beforeEach(() => lab = createLibraryLab())
afterEach(() => lab.cleanUp())

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub'}

describe('status while another process changes the library', () => {
    /** Runs the work each time the status reads the records. */
    const interleaved = (work: () => Promise<unknown>): CommandRunner => ({
        run: async (command, args, options) => {
            const output = await runner.run(command, args, options)
            if (args.includes('ls-tree')) {
                await work()
            }
            return output
        },
    })

    test('looks again, and tells of one moment', async () => {
        const other = await lab.init(FILES)
        const works = [() => carryOut(other, {kind: 'move', from: 'Drums', to: 'Kit'})]
        const library = await lab.open({runner: interleaved(async () => works.pop()?.())})
        const {head, ...status} = await library.status()
        expect(head).toBe((await other.log())[0].id)
        expect(status).toMatchObject({samples: 3, pending: false, waiting: [], scan: {missing: [], unknown: []}})
        expect(works).toEqual([])
    })

    test('gives up with LOCKED if it never stops', async () => {
        const other = await lab.init(FILES)
        let turn = 0
        const library = await lab.open({runner: interleaved(() => {
            turn++
            return carryOut(other, {kind: 'move', from: `Bass${turn === 1 ? '' : turn - 1}`, to: `Bass${turn}`})
        })})
        const refused = await refusal(library.status())
        expect(refused.code).toBe('LOCKED')
        expect(refused.message).toMatch(/being changed/)
    })
})
