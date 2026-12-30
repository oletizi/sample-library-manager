/** How it is put into words what this machine holds, and what a command does to its folder. */
import {Rules} from "@/manager/holding/rules"
import {LibraryStatus} from "@/manager/library-status"
import {pathKey} from "@/manager/paths"
import {ListedSample} from "@/manager/sample-library"
import {sizeText} from "@/manager/sizes"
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

export const effectText = ({here: {leaving, arriving}}: Pick<Plan, 'here'>): string =>
    `On this machine: ${leaving === 1 ? '1 file leaves' : `${leaving} files leave`} the folder, and `
    + `${arriving === 1 ? '1 sample begins' : `${arriving} samples begin`} to belong here`

export const listedLines = (samples: readonly ListedSample[]): string[] =>
    samples.map(({path, held}) => held ? path : `${path} (not on this machine)`)

/** Nothing on a machine that holds everything. */
export const notHeldLines = ({notHeld: {samples, bytes}}: Pick<LibraryStatus, 'notHeld'>): string[] => samples === 0 ? []
    : [`Not held on this machine: ${samples} ${samples === 1 ? 'sample' : 'samples'}, ${sizeText(bytes)}; to see which folders, type: sample-library hold`]

/** What follows the samples that a hold could not put into the folder. */
export const FETCHED_BY_SYNC = 'A connected machine that has the audio sends it with: sample-library sync'
