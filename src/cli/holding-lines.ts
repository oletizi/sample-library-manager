/** How it is put into words what this machine holds, and what a command does to its folder. */
import {Rules} from "@/manager/holding/rules"
import {LibraryStatus} from "@/manager/library-status"
import {pathKey} from "@/manager/paths"
import {ListedSample} from "@/manager/sample-library"
import {sizeText} from "@/manager/sizes"
import {AudioAmount, Sharing, SyncReport} from "@/manager/sync/types"
import {Plan} from "@/manager/types"

/** The folders, each after those that it is in. */
export function rulesLines(rules: Rules): string[] {
    if (rules.length === 0) {
        return ['This machine holds the whole library.']
    }
    const word = (held: boolean): string => held ? 'held' : 'not held'
    const isAnyHeld = rules.find(({folder}) => folder === '')?.held ?? true
    const named = rules.filter(({folder}) => folder !== '')
        .map(({folder, held}) => ({key: pathKey(folder).split('/').join('\0'), line: `  ${folder}: ${word(held)}`}))
        .sort((a, b) => a.key < b.key ? -1 : 1)
    return ['What this machine holds:', `  everything else: ${word(isAnyHeld)}`, ...named.map(({line}) => line)]
}

const UNSETTLED = 'Choices of folders from before and after this machine was put back from a backup stand side by side, as neither knew of the '
    + 'other. Everything that either of them keeps is kept. To settle it, name the folders that you want with sample-library hold, or those '
    + 'that you do not want with sample-library release'

/** Nothing if it is settled what this machine holds. */
export const unsettledLines = ({unsettledRules}: Pick<SyncReport, 'unsettledRules'>): string[] =>
    unsettledRules === null ? [] : [`${UNSETTLED}. Until then it is as follows.`, ...rulesLines(unsettledRules).map(line => `  ${line}`)]

export const effectText = ({here: {leaving, arriving}}: Pick<Plan, 'here'>): string =>
    `On this machine: ${leaving === 1 ? '1 file leaves' : `${leaving} files leave`} the folder, and `
    + `${arriving === 1 ? '1 sample begins' : `${arriving} samples begin`} to belong here`

export const listedLines = (samples: readonly ListedSample[]): string[] =>
    samples.map(({path, held}) => held ? path : `${path} (not on this machine)`)

/** Nothing on a machine that holds everything. */
export const notHeldLines = ({notHeld: {samples, bytes}}: Pick<LibraryStatus, 'notHeld'>): string[] => samples === 0 ? []
    : [`Not held on this machine: ${samples} ${samples === 1 ? 'sample' : 'samples'}, ${sizeText(bytes)}; to see which folders, type: sample-library hold`]

const audioText = ({files, bytes}: AudioAmount): string => `${files} ${files === 1 ? 'file' : 'files'} of audio (${sizeText(bytes)})`

/** What a sync has let go of. */
export const releasedLines = ({released}: Pick<SyncReport, 'released'>): string[] => released.files === 0 ? []
    : [`${audioText(released)} that this machine does not hold ${released.files === 1 ? 'was' : 'were'} removed from it, as an archive has just read its own copy.`]

/** What is still here for want of an archive that confirms it. This is no trouble. */
export const leavingLines = ({stillLeaving}: Pick<Sharing, 'stillLeaving'>): string[] => stillLeaving.files === 0 ? []
    : [`${audioText(stillLeaving)} that this machine does not hold still ${stillLeaving.files === 1 ? 'takes' : 'take'} up space here, until an archive `
        + 'confirms that it has it. A sync that reaches one asks for that: sample-library sync']

/** An archive says no more than that, so nothing is said of why. */
export const NOT_CONFIRMED = 'No archive has confirmed that it has the audio of these, so it stays on this machine; the next sync asks again'

/** Followed by the samples, each with the reason. */
export const NOT_REMOVED = 'The audio of these, which this machine does not hold, could not be removed from it, for the reason that follows each'

/** What follows the samples that a hold could not put into the folder. */
export const FETCHED_BY_SYNC = 'A connected machine that has the audio sends it with: sample-library sync'
