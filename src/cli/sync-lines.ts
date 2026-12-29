/** What is said about other machines. */
import {group, localTime, noteLines, skippedByImport} from "@/cli/output"
import {sizeText} from "@/manager/sizes"
import {Reading, TakenAudio} from "@/manager/join"
import {LibraryPath} from "@/manager/types"
import {Connected, MachineOutcome, Peer, Sharing, SyncProgress, SyncReport} from "@/manager/sync/types"

const nameOf = (name: string, address: string): string => address === '' || address === name ? name : `${name} (${address})`

const some = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`

export function progressLine({machine, direction, files, ofFiles, bytes, ofBytes}: SyncProgress): string {
    return `${direction === 'sending' ? 'Sending to' : 'Fetching from'} ${machine}: ${files} of ${ofFiles} files, `
        + `${sizeText(bytes)} of ${sizeText(ofBytes)}`
}

export const readingLine = ({files, bytes}: Reading): string =>
    `Reading ${some(files, 'file')} (${sizeText(bytes)}) of the older copy that can be of use; this can take a long time for many.`

export function connectedLines({address, machine: {name, archive}, note}: Connected): string[] {
    return [
        `Connected to ${nameOf(name, address)}${archive ? ', which keeps every version of all audio' : ''}.`,
        ...noteLines(note),
        'Nothing was exchanged yet. To do that, run: sample-library sync',
    ]
}

function audioText({audioFetched, audioSent, audioUnconfirmed}: MachineOutcome): string {
    const parts = [
        ...audioFetched === 0 ? [] : [`${some(audioFetched, 'file')} of audio fetched`],
        ...audioSent === 0 ? [] : [audioFetched === 0 ? `${some(audioSent, 'file')} of audio sent` : `${audioSent} sent`],
        ...audioUnconfirmed === 0 ? [] : [`${some(audioUnconfirmed, 'file')} of audio that it needs did not get there`],
    ]
    return parts.join(', ')
}

function historyText({received, delivered, applied}: MachineOutcome): string {
    return `its changes are ${received ? 'here' : 'not here'}, and it has `
        + (!delivered ? 'not received yours' : applied ? 'yours' : 'received yours, and shows them once sync is run there')
}

function machineLines(outcome: MachineOutcome): string[] {
    const {name, address, reached, problem, note} = outcome
    const whole = nameOf(name, address)
    if (!reached) {
        return [`${whole}: not reached. ${problem ?? ''}`.trim(), ...note === null ? [] : [`  ${note}`]]
    }
    const audio = audioText(outcome)
    return [
        `${whole}: ${historyText(outcome)}.${audio === '' ? '' : ` ${audio}.`}`,
        ...problem === null ? [] : [`  Not everything was done: ${problem}`],
        ...note === null ? [] : [`  ${note}`],
    ]
}

const NOWHERE = 'No machine that was reached has the audio of these, or it is damaged here and no other has a sound copy, so the folder may '
    + 'not have them as they should be. Sync again when the machine that they were made on is on and has them, or import an older copy of '
    + 'the samples: sample-library import <old folder>'
const OLD_NOWHERE = 'No machine that was reached has the audio of these older versions or deleted samples'
const KEPT = 'Left as they were in the folder: another file or an edit is there, or the file cannot be replaced (see status)'

const UNREAD = 'Cannot be read in the older copy, so nobody can tell what they hold; what the library needs was fetched if it could be'

/** `isWhole` says whether everything was done, which the exit code tells too. */
export function joinedLines({folder, samples, report: {machines, missing, kept, damagedList}, taken}: {
    readonly folder: string; readonly samples: number; readonly report: SyncReport; readonly taken: TakenAudio | null
}, isWhole: boolean): string[] {
    return [
        `This machine is a member of the library now: ${folder}`,
        `Samples: ${samples}`,
        ...taken === null ? [] : [`${some(taken.files, 'file')} of audio (${sizeText(taken.bytes)}) taken from the older copy, which is as it was.`],
        ...machines.flatMap(machineLines),
        ...group(UNREAD, taken?.unreadable ?? []),
        ...group(NOWHERE, missing),
        ...skippedByImport(missing),
        ...group(KEPT, kept),
        ...noteLines(damagedList),
        isWhole ? 'From now on, this exchanges changes with the other machine: sample-library sync'
            : 'Not everything is here yet. To go on, run: sample-library sync',
    ]
}

function aloneLine(unsent: number): string {
    return unsent === 0
        ? 'No other machine is connected here, but those that sync with this one have everything that is recorded here.'
        : `Nothing was sent, as no other machine is connected. ${some(unsent, 'change')} recorded here ${unsent === 1 ? 'is' : 'are'} on no other `
            + 'machine, as far as this one knows. To connect one, run: sample-library connect <address>. Or run sync on a machine '
            + 'where this one is connected'
}

/** What is not recorded was not sent, which nobody would notice otherwise. */
function unrecordedLines(names: readonly LibraryPath[]): string[] {
    return names.length === 0 ? [] : [`${some(names.length, 'new or edited file')} in the folder ${names.length === 1 ? 'is not recorded, so it was'
        : 'are not recorded, so they were'} not sent. To see what to do, run: sample-library status`]
}

export function syncLines(report: SyncReport): string[] {
    const {affected, machines, missing, missingOldVersions, kept, damagedList, unrecorded, unsent} = report
    return [
        ...machines.length > 0 ? machines.flatMap(machineLines)
            : [aloneLine(unsent)],
        affected === 0 ? 'Nothing changed here.' : `${some(affected, 'sample')} changed here.`,
        ...group(NOWHERE, missing),
        ...skippedByImport(missing),
        ...group(OLD_NOWHERE, missingOldVersions, true),
        ...group(KEPT, kept),
        ...unrecordedLines(unrecorded),
        ...noteLines(damagedList),
    ]
}

function knownLine({address, machine: {name, archive}, lastSync, delivered, applied, problem}: Peer): string {
    const role = archive ? 'archive, ' : ''
    const when = lastSync === null ? 'no sync yet' : `last sync ${localTime(new Date(lastSync))}`
    const state = delivered === null || applied ? '' : '; it had received your changes then, but not taken them in'
    return `  ${nameOf(name, address)}, ${role}${when}${state}${problem === null ? '' : `; the last attempt failed: ${problem}`}`
}

const NO_ARCHIVE = 'None of these machines is an archive, and neither is this one, so nobody is sure to keep the versions that you replace '
    + 'or delete. On the machine that is to keep them all, run: sample-library machine --archive'

/** Little if no other machine has to do with the library. */
export function sharingLines({unsent, notArchived, missing, unmerged, machines, damagedList, archivedLists}: Sharing): string[] {
    const isShared = machines.length > 0
    return [
        ...isShared ? ['Other machines:', ...machines.map(knownLine)] : [],
        ...isShared && notArchived === null ? [NO_ARCHIVE] : [],
        ...isShared && unsent > 0 ? [`${some(unsent, 'change')} that no other machine has yet; run: sample-library sync`] : [],
        ...group('These machines have sent changes that are not in the library yet; run: sample-library sync', unmerged),
        ...isShared ? group('The audio of these is not on this machine yet; run: sample-library sync', missing, true) : [],
        ...isShared ? group('No archive is known to have a sound copy of every version of these; to exchange them, run: sample-library sync',
            notArchived ?? [], true) : [],
        ...archivedLists,
        ...noteLines(damagedList),
    ]
}
