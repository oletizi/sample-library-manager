/** Brings what another machine has recorded into the library and its folder. */
import {ManagerError} from "@/manager/errors"
import {sweepStaging} from "@/manager/file-cloner"
import {Journal} from "@/manager/journal/git-journal"
import {HistorySource} from "@/manager/journal/history-source"
import {Layout} from "@/manager/layout"
import {MergedHistory, mergeHistory} from "@/manager/merge/history-merger"
import {ApplyResult, ApplyStep, countAltered, NOTHING_LEFT, PendingChanges, recording, union} from "@/manager/pending-changes"
import {CommandRunner} from "@/manager/process"
import {NOTHING_RECORDED, writeNote} from "@/manager/recorded-files"
import {ChangeId} from "@/manager/types"

/** What a merge did; `change` is the head afterwards, and `affected` counts what is shown differently since. */
export interface MergeResult extends ApplyResult {
    /** With 'nothing-new' the library is as it was. With 'forwarded' it had no changes that the other one lacked. */
    readonly merged: MergedHistory['result']
}

export interface MergingDeps {
    readonly layout: Layout
    /** The ID of this machine. */
    readonly machine: string
    readonly journal: Journal
    readonly pending: Pick<PendingChanges, 'settle' | 'noteCurrent' | 'followHead'>
    readonly runner: CommandRunner
    readonly onStep: (step: ApplyStep) => void
}

export interface Merging {
    /**
     * Merges a history that the journal has received from the machine with the ID `sender`, and brings the folder up
     * to date. Needs the library's lock. Calls `onRecorded` as soon as the head has moved.
     */
    mergeLocked(theirs: ChangeId, sender: string, onRecorded: (change: ChangeId) => void): Promise<MergeResult>

    /**
     * The same for everything that was received and that our head does not contain, one machine after another by ID. It
     * tells itself what was recorded before a failure. With `onRefused` a history that turns out to be bad is told to that,
     * and the others are merged all the same.
     */
    mergeReceivedLocked(onRefused?: (sender: string, error: ManagerError) => void): Promise<readonly MergeResult[]>
}

/** Has the journal receive another machine's history, or tells whose was refused. `own` is the ID of this machine. */
export async function receiveFrom(journal: Journal, from: HistorySource, sender: string, own: string): Promise<ChangeId> {
    try {
        return await journal.receive(from, sender)
    } catch (e) {
        if (!(e instanceof ManagerError) || e.code !== 'JOURNAL_REFUSED') {
            throw e
        }
        if (sender === own) {
            // It is the ID that was refused, and not what this machine has recorded.
            throw new ManagerError(e.code, `Nothing was merged, and nothing was changed here. ${e.message}`, e.details)
        }
        const name = (await journal.changes()).find(change => change.machine === sender)?.machineName
        const whose = name === undefined ? `the machine ${sender}` : `the machine ${JSON.stringify(name)}`
        throw new ManagerError(e.code, `The changes of ${whose} were refused, and nothing was changed here. ${e.message}`, e.details)
    }
}

/** The failure of a merge after others that were finished, which would not be told of otherwise. */
function afterOthers(finished: number, failure: unknown): unknown {
    if (finished === 0 || !(failure instanceof Error)) {
        return failure
    }
    const message = `${failure.message}. The changes of ${finished === 1 ? 'one other machine' : `${finished} other machines`} `
        + 'were merged before that, and the sample folder has followed them'
    return failure instanceof ManagerError ? new ManagerError(failure.code, message, failure.details, failure.change)
        : new Error(message, {cause: failure})
}

export function createMerging({layout, machine, journal, pending, runner, onStep}: MergingDeps): Merging {
    const {settle, noteCurrent, followHead} = pending

    async function mergeLocked(theirs: ChangeId, sender: string,
        onRecorded: (change: ChangeId) => void): Promise<MergeResult> {
        const {head, state, finished} = await settle()
        const earlier = finished ?? NOTHING_LEFT
        if (await journal.contains(head, theirs)) {
            return {change: head, affected: 0, skipped: [], kept: earlier.kept, missing: earlier.missing, merged: 'nothing-new'}
        }
        await sweepStaging(runner, layout.staging)
        const before = await journal.records(head)
        const current = await noteCurrent(state, before)
        // It records no files, but it tells where the folder was if its state is lost before it has followed.
        await writeNote(layout.recorded, head, NOTHING_RECORDED)
        onStep('noted')

        const {head: change, result} = await mergeHistory(journal, theirs,
            {version: 1, kind: 'merge', machine, summary: 'Merge the changes of another machine', from: sender})
        onRecorded(change)
        onStep('committed')

        const records = await journal.records(change)
        const {kept, missing} = await followHead(change, records, current, NOTHING_RECORDED)
        return {
            change, affected: countAltered(before, records), skipped: [],
            kept: union(earlier.kept, kept), missing: union(earlier.missing, missing), merged: result,
        }
    }

    async function mergeReceivedLocked(onRefused?: (sender: string, error: ManagerError) => void): Promise<readonly MergeResult[]> {
        const results: MergeResult[] = []
        for (const [sender, theirs] of await journal.received()) {
            // Asked each time, since what came from one machine can contain what came from the next.
            if (!await journal.contains(await journal.head(), theirs)) {
                try {
                    results.push(await recording(onRecorded => mergeLocked(theirs, sender, onRecorded)))
                } catch (e) {
                    // Nothing was recorded then. Whatever else fails is about this machine, not about what it has received.
                    if (onRefused && e instanceof ManagerError && (e.code === 'BAD_RECORD' || e.code === 'JOURNAL_REFUSED')) {
                        onRefused(sender, e)
                        continue
                    }
                    throw afterOthers(results.length, e)
                }
            }
        }
        return results
    }

    return {mergeLocked, mergeReceivedLocked}
}
