import {historyIn} from "@/manager/ancestry"
import {Change} from "@/manager/types"

const change = (id: string, at: number, ...parents: string[]): Change =>
    ({version: 1, kind: 'edit', machine: 'm', machineName: 'm', summary: '', id, at: new Date(at), parents})

test('the history of a change is what its parents lead to, whatever the order and the times say', () => {
    // d merges b and c, which were both made after a. The clock of c was wrong.
    const changes = [change('d', 4, 'b', 'c'), change('c', 0, 'a'), change('b', 9, 'a'), change('a', 5)]
    for (const list of [changes, [...changes].reverse()]) {
        expect([...historyIn(list, 'd')].sort()).toEqual(['a', 'b', 'c', 'd'])
        expect([...historyIn(list, 'b')].sort()).toEqual(['a', 'b'])
        expect([...historyIn(list, 'c')].sort()).toEqual(['a', 'c'])
    }
    expect([...historyIn(changes, 'unknown')]).toEqual([])
})
