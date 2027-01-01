/** What a plan does to the sample folder of this machine, which need not hold what the plan is about. */
import {FolderState} from "@/manager/folder-state"
import {HeldLibrary, isHolding, rulesAfter} from "@/manager/holding/planner"
import {partOnce, Part, partWith, recordsHere, RulesSource} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import type {NeededAudio} from "@/manager/needed-audio"
import {SeenPlan} from "@/manager/plan-input"
import {PlanInput} from "@/manager/planner"
import {ChangeId, Plan, SampleId, SampleRecord} from "@/manager/types"

/** The records as the plan leaves them. The content of what it takes in is not known yet, and does not matter here. */
function recordsAfter({deltas, ingests}: SeenPlan, records: ReadonlyMap<SampleId, SampleRecord>): ReadonlyMap<SampleId, SampleRecord> {
    const after = new Map(records)
    deltas.forEach(delta => after.set(delta.after.id, delta.after))
    ingests.forEach(({record}) => after.set(record.id, {...record, content: {hash: '', size: 0}}))
    return after
}

/** What will belong on this machine once the plan is carried out, which leaves these records. */
export async function partAfter({operation, meta}: SeenPlan, head: ChangeId, result: ReadonlyMap<SampleId, SampleRecord>, library: HeldLibrary,
    journal: RulesSource & Pick<Journal, 'changes'>): Promise<Part> {
    return isHolding(operation) ? partWith(rulesAfter(operation, library).rules) : partOnce(journal, meta.machine, head, meta, result)
}

/** `foresee` tells what is still to be fetched after the plan. */
export async function withEffect(plan: SeenPlan, {head, records, part, scan}: PlanInput, state: FolderState, library: HeldLibrary,
    journal: RulesSource & Pick<Journal, 'changes'>, foresee: NeededAudio['foresee']): Promise<Plan> {
    const {operation, ingests} = plan
    const result = recordsAfter(plan, records)
    const next = await partAfter(plan, head, result, library, journal)
    const [before, after] = [recordsHere(part, records), recordsHere(next, result)]
    // What is edited stays until it is recorded, and what is not there cannot leave.
    const staying = new Set([...scan.missing, ...[...scan.edited, ...scan.unjudged].map(file => file.path)])
    const ceasing = [...state.entries].filter(([name, {id}]) => before.has(id) && !after.has(id) && !staying.has(name)).length
    const recorded = operation.kind === 'record' ? ingests.filter(({record}) => !after.has(record.id)).length : 0
    return {
        ...plan, toFetch: await foresee(plan, after, state, scan.missing),
        here: {leaving: ceasing + recorded, arriving: [...after.keys()].filter(id => !before.has(id)).length},
    }
}
