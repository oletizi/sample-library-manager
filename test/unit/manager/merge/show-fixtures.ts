import {SampleState, SampleWrites, Write} from "@/manager/merge/types"
import {ChangeId, Content, LibraryPath} from "@/manager/types"

export const C1 = '1'.repeat(40)
export const C2 = '2'.repeat(40)
export const C3 = '3'.repeat(40)
export const LOW: Content = {hash: '1a2b3c4d'.padEnd(64, '0'), size: 10}
export const MIDDLE: Content = {hash: '5e6f7a8b'.padEnd(64, '0'), size: 11}
export const HIGH: Content = {hash: '9c0d1e2f'.padEnd(64, '0'), size: 12}

/** One value, or several with the changes that wrote them. */
type Given<T> = T | readonly (readonly [ChangeId, T])[]

function isSeveral<T>(given: Given<T>): given is readonly (readonly [ChangeId, T])[] {
    return Array.isArray(given)
}

function writes<T>(given: Given<T>): readonly Write<T>[] {
    return isSeveral(given) ? given.map(([change, value]) => ({value, change})) : [{value: given, change: null}]
}

export function sample({path, content = LOW, state = 'live'}: {
    path: Given<LibraryPath>; content?: Given<Content>; state?: Given<SampleState>
}): SampleWrites {
    return {path: writes(path), content: writes(content), state: writes(state)}
}
