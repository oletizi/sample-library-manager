import {deltaLine} from "@/cli/output"
import {isDeltaUnder, lastSeen} from "@/manager/deltas"
import {RecordDelta} from "@/manager/types"
import {planUndo} from "@/manager/undo-planner"
import {inputOf, sample} from "./plan-fixtures"

const copy = sample(1, 'Drums/kick (conflict 1a2b3c4d).wav')
const kick = sample(2, 'Drums/kick.wav')
const dropped: RecordDelta = {before: copy, after: null}
const moved: RecordDelta = {before: kick, after: {...kick, path: 'Kits/kick.wav'}}

describe('a delta without after, for a conflict copy that a merge dropped', () => {
    test('is known by the sample as it was', () => {
        expect(lastSeen(dropped)).toBe(copy)
        expect(isDeltaUnder(dropped, 'Drums')).toBe(true)
        expect(isDeltaUnder(dropped, 'Kits')).toBe(false)
    })

    test('has a line of its own', () => {
        expect(deltaLine(dropped)).toBe('drop the conflict copy Drums/kick (conflict 1a2b3c4d).wav')
    })

    test('is left out when the rest of its change is undone', () => {
        const input = inputOf([{...kick, path: 'Kits/kick.wav'}])
        const plan = planUndo({kind: 'undo', change: 'a'.repeat(40)}, input, [dropped, moved])
        expect(plan.deltas).toEqual([{before: {...kick, path: 'Kits/kick.wav'}, after: kick}])
    })
})

test('any other delta counts both where the sample was and where it is', () => {
    expect(lastSeen(moved).path).toBe('Kits/kick.wav')
    expect(['Drums', 'Kits', 'Loops'].map(folder => isDeltaUnder(moved, folder))).toEqual([true, true, false])
})
