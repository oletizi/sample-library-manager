import {isDeepStrictEqual} from "node:util"
import {ManagerError} from "@/manager/errors"
import {CHANGE_ID} from "@/manager/journal/change-meta"
import {ConflictEntry, SampleState, Write} from "@/manager/merge/types"
import {isRecordablePath, UUID} from "@/manager/record"
import {Content, LibraryPath, SampleId} from "@/manager/types"

const HEADER = 'sample-conflict 1'
const CONTENT = /^([0-9a-f]{64}) (0|[1-9][0-9]*)$/

function badConflict(id: SampleId, reason: string): ManagerError {
    return new ManagerError('BAD_RECORD', `Bad conflict entry ${JSON.stringify(id)}: ${reason}`, [id])
}

function writeLines<T>(word: string, writes: readonly Write<T>[] | undefined, text: (value: T) => string): string[] {
    return (writes ?? []).map(({value, change}) => `${word} ${change ?? '-'} ${text(value)}`)
}

/**
 * The one text form of a conflict entry: the samples it points to, then the writes of each field by change ID.
 * A lone write has - for its change. The id is the file name, not part of the text. An entry that parseConflict
 * would not give back as it is, such as one with writes in another order, is refused.
 */
export function serializeConflict(entry: ConflictEntry): string {
    const {id, copyOf, sameAs, path, content, state} = entry
    const text = [
        HEADER,
        ...copyOf === undefined ? [] : [`copy-of ${copyOf}`],
        ...sameAs === undefined ? [] : [`same-as ${sameAs}`],
        ...writeLines('path', path, value => value),
        ...writeLines('content', content, ({hash, size}) => `${hash} ${size}`),
        ...writeLines('state', state, value => value),
    ].join('\n') + '\n'
    const given = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))
    if (!isDeepStrictEqual(parseConflict(id, text), given)) {
        throw badConflict(id, 'its text would not say the same')
    }
    return text
}

/** Reads a conflict entry, refusing any text that serializeConflict would not write. */
export function parseConflict(id: SampleId, text: string): ConflictEntry {
    if (!UUID.test(id)) {
        throw badConflict(id, 'the id is not a lower-case UUID')
    }
    const lines = text.split('\n')
    if (lines[0] !== HEADER || lines[lines.length - 1] !== '') {
        throw badConflict(id, 'the text is not a version 1 conflict entry')
    }
    const end = lines.length - 1
    let next = 1

    /** The lines from here on that begin with the word, without it. */
    function take(word: string): string[] {
        const found: string[] = []
        for (; next < end && lines[next].startsWith(`${word} `); next++) {
            found.push(lines[next].slice(word.length + 1))
        }
        return found
    }

    function sample(word: string): SampleId | undefined {
        const found = take(word)
        if (found.length > 1 || found.some(other => !UUID.test(other))) {
            throw badConflict(id, `${word} does not name one sample`)
        }
        if (found[0] === id) {
            throw badConflict(id, `${word} names the sample itself`)
        }
        return found[0]
    }

    function writes<T>(word: string, read: (text: string) => T): readonly Write<T>[] | undefined {
        const found = take(word).map((line): Write<T> => {
            const space = line.indexOf(' ')
            const change = line.slice(0, Math.max(space, 0))
            if (change !== '-' && !CHANGE_ID.test(change)) {
                throw badConflict(id, `${JSON.stringify(line)} does not begin with a change`)
            }
            return {value: read(line.slice(space + 1)), change: change === '-' ? null : change}
        })
        // Only a lone write goes without its change, and always does.
        const isInOrder = found.length === 1 ? found[0].change === null : found.every(({change}, index) => {
            const previous = index === 0 ? '' : found[index - 1].change
            return change !== null && previous !== null && previous < change
        })
        if (!isInOrder) {
            throw badConflict(id, `the changes of its ${word} are not in order, each once`)
        }
        return found.length === 0 ? undefined : found
    }

    const copyOf = sample('copy-of')
    const sameAs = sample('same-as')
    const path = writes('path', (value): LibraryPath => {
        if (!isRecordablePath(value)) {
            throw badConflict(id, `the path ${JSON.stringify(value)} is not a library path`)
        }
        return value
    })
    const content = writes('content', (value): Content => {
        const [, hash, digits] = CONTENT.exec(value) ?? []
        const size = Number(digits)
        if (hash === undefined || !Number.isSafeInteger(size)) {
            throw badConflict(id, `${JSON.stringify(value)} is not a content`)
        }
        return {hash, size}
    })
    const state = writes('state', (value): SampleState => {
        if (value !== 'live' && value !== 'deleted') {
            throw badConflict(id, `${JSON.stringify(value)} is not a state`)
        }
        return value
    })
    if (next !== end) {
        throw badConflict(id, `${JSON.stringify(lines[next])} is unknown or out of place`)
    }
    if (end === 1) {
        throw badConflict(id, 'it says nothing')
    }
    return {
        id,
        ...copyOf === undefined ? {} : {copyOf},
        ...sameAs === undefined ? {} : {sameAs},
        ...path === undefined ? {} : {path},
        ...content === undefined ? {} : {content},
        ...state === undefined ? {} : {state},
    }
}

/** Where a conflict entry lives in the journal. */
export function conflictFile(id: SampleId): string {
    return `conflicts/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`
}
