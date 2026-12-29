/** Imports that are killed at every step, each on a library of its own, and then run again. */
import {CommandRunner} from "@/manager/process"
import {pictureOf} from "../sync/join-lab"
import {atStep, isReading, MOST_STEPS} from "../sync/sync-sweep"
import {bringIn, choose, forget, oldFolder} from "./import-lab"
import {gate, runAndKill} from "./kill-switch"
import {createLibraryLab, hashes, listed, runner} from "./library-lab"
import {CLEAN, createTwin} from "./twin-lab"

const FILES = {'Drums/kick.wav': 'kick', 'Drums/snare.wav': 'snare', 'Bass/sub.wav': 'sub', 'New/ride.wav': 'ride'}
/** Two that have changed places, one that has moved, a copy, a new sound, another one at a path in use, and one whose stored copy is gone. */
const OLD = {
    'Drums/kick.wav': 'snare', 'Drums/snare.wav': 'kick', 'Cymbals/ride.wav': 'ride', 'Cymbals/ride 2.wav': 'ride', 'Hats/open.wav': 'open',
    'Bass/sub.wav': 'other sub', 'Bass/low.wav': 'lost',
}
const AFTER = {
    'Drums/kick.wav': 'snare', 'Drums/snare.wav': 'kick', 'Cymbals/ride.wav': 'ride', 'Cymbals/ride 2.wav': 'ride', 'Hats/open.wav': 'open',
    'Bass/sub.wav': 'sub', 'Bass/sub (other version).wav': 'other sub', 'Bass/low.wav': 'lost',
}
const CHOICES = [...choose('moved', ''), ...choose('copies', '')]
/** Every file alone, so that there are steps between them. */
const LIMITS = {transfer: {files: 1, bytes: 1024, idleS: 120}}

/**
 * Does so for each `parts`th program that is run to alter something, folder that is made, and file that is renamed, linked or removed.
 * How many there are shows when an import comes to its end. The file with the test has to mock node:fs/promises.
 */
export async function killEachImport(part: number, parts: number): Promise<{steps: number; before: number; after: number}> {
    const killable: CommandRunner = {
        run: (...run) => isReading(run[0], run[1]) ? runner.run(...run) : gate(() => runner.run(...run), 'command'),
    }
    const first = createLibraryLab()
    try {
        await first.init({...FILES, 'Bass/low.wav': 'lost'})
        const old = oldFolder(first, OLD)
        const picture = pictureOf(old)
        forget(first, 'lost')
        const before = {files: first.snapshot(), changes: (await (await first.open()).log()).length}
        // Whether the kill came before the change was recorded or after.
        const seen = {before: 0, after: 0}
        for (let step = part + 1; step < MOST_STEPS; step += parts) {
            let wasKilled = false
            await atStep(step, async () => {
                const lab = createTwin(first)
                try {
                    const killed = await lab.open({runner: killable, limits: LIMITS})
                    wasKilled = await runAndKill({left: step, afterwards: Math.floor(step / parts) % 2 === 0, only: ['command', 'mkdir', 'rm', 'rename', 'link', 'unlink']},
                        () => bringIn(killed, old, ...CHOICES))
                    const library = await lab.open()
                    const changes = (await library.log()).length
                    const isRecorded = changes > before.changes
                    seen[isRecorded ? 'after' : 'before']++
                    expect(await listed(library)).toEqual(hashes(isRecorded ? AFTER : before.files))
                    if (!isRecorded) {
                        expect(lab.snapshot()).toEqual(before.files)
                    }
                    // No record without its audio.
                    const {journal: problems, missing, damaged} = await library.check()
                    expect([problems, damaged, missing.length]).toEqual([[], [], isRecorded || lab.isStored('lost') ? 0 : 1])

                    const result = await bringIn(library, old, ...CHOICES)
                    expect(result).toMatchObject({affected: isRecorded ? 0 : 6, kept: [], missing: [], comparison: {same: 7, elsewhere: [], allHeld: true}})
                    expect(lab.snapshot()).toEqual(AFTER)
                    expect(await library.status()).toMatchObject({pending: false, waiting: [], scan: CLEAN})
                    expect((await library.log()).length).toBe(before.changes + 1)
                    expect(pictureOf(old)).toEqual(picture)
                } finally {
                    lab.cleanUp()
                }
            })
            if (!wasKilled) {
                return {steps: step, ...seen}
            }
        }
        throw new Error('An import has no end')
    } finally {
        first.cleanUp()
    }
}
