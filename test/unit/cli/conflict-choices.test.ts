/** What status offers about random conflicts is carried out in memory, by the planner's own rules. */
import {Choice, choicesFor, Step} from "@/cli/conflict-choices"
import {describeConflicts, resolveUnder} from "@/manager/conflicts"
import {settleChange} from "@/manager/merge/settle"
import {show} from "@/manager/merge/show"
import {ShownSamples} from "@/manager/merge/types"
import {isUnder} from "@/manager/paths"
import {planDelete, planMove} from "@/manager/planner"
import {Conflict, LibraryPath, SampleRecord} from "@/manager/types"
import {generator, randomLibrary} from "../manager/merge/random-library"
import {seedsFrom} from "../manager/merge/seeds"
import {applied} from "../manager/merge/settle-fixtures"
import {inputOf, scanOf} from "../manager/plan-fixtures"

/** CHOICE_SEEDS=<first>:<count> runs other seeds than the usual ones. */
const [FIRST, RUNS] = seedsFrom('CHOICE_SEEDS', '1:600')

const live = ({records}: ShownSamples): SampleRecord[] => [...records.values()].filter(({deleted}) => !deleted)

function carryOut(shown: ShownSamples, step: Step, unused: LibraryPath): ShownSamples {
    if (step.command === 'record') {
        throw new Error('There is no edit to record')
    }
    if (step.command === 'resolve') {
        return applied(shown, resolveUnder(shown, step.path).changed)
    }
    const input = inputOf([...shown.records.values()])
    if (step.command !== 'mv') {
        const {deltas} = planDelete({kind: 'delete', path: step.path}, input)
        return applied(shown, settleChange(shown, deltas.map(({after}) => after)))
    }
    const to = step.to ?? unused
    // The command line refuses a folder as the target.
    if (live(shown).some(({path}) => isUnder(path, to) && !isUnder(to, path))) {
        throw new Error(`${to} is a folder`)
    }
    const {deltas} = planMove({kind: 'move', from: step.path, to}, input)
    return applied(shown, settleChange(shown, deltas.map(({after}) => after)))
}

it('everything offered can be done, and ends the conflict that it is offered for', () => {
    const seen = new Map<string, number>()
    for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
        const shown = show(randomLibrary(generator(seed)))
        const all = describeConflicts(shown)
        for (const conflict of all) {
            const count = (now: ShownSamples): number => describeConflicts(now).filter(({kind}) => kind === conflict.kind).length
            const choices: readonly Choice[] = choicesFor(conflict, {samples: live(shown), scan: scanOf(), folders: new Map(), skipped: new Set()})
            for (const {label, steps} of choices) {
                try {
                    const after = steps.reduce((now, step, n) => carryOut(now, step, `unused ${n}`), shown)
                    if (count(after) >= count(shown)) {
                        throw new Error('The conflict is still there')
                    }
                } catch (error) {
                    throw new Error(`Seed ${seed}, ${JSON.stringify(conflict)}, ${label}: ${error instanceof Error ? error.message : error}`)
                }
                for (const what of ['inside the other', 'where another sample is', 'is a sample and not', 'is a folder with']) {
                    seen.set(what, (seen.get(what) ?? 0) + (label.includes(what) ? 1 : 0))
                }
            }
        }
    }
    expect([...seen].filter(([, times]) => times === 0)).toEqual([])
})

it('names an obstacle that is not recorded, but not an edit of the sample itself', () => {
    const conflict: Conflict = {kind: 'moved-twice', path: 'a.wav', others: ['b.wav']}
    const id = '00000000-0000-4000-8000-000000000001'
    const samples = [{id, path: 'a.wav', content: {hash: '1', size: 1}, deleted: false}]
    const labels = (scan: Parameters<typeof scanOf>[0]): string =>
        choicesFor(conflict, {samples, scan: scanOf(scan), folders: new Map(), skipped: new Set()}).map(({label}) => label).join('\n')
    expect(labels({unknown: ['b.wav']})).toContain('not recorded')
    expect(labels({edited: [{path: 'b.wav', base: {id, hash: '1', size: 1, mtimeMs: 1}}]})).toContain('to move it to b.wav')
})
