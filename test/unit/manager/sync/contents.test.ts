import {mock} from "jest-mock-extended"
import {setTimeout as sleep} from "node:timers/promises"
import {BlobStore} from "@/manager/blob-store"
import {storedOf} from "@/manager/sync/contents"
import {Content} from "@/manager/types"

const contents: readonly Content[] = ['f3', '0a', 'b7', '0a1', '9c', 'e0', '11', 'b6', 'd2', '4d'].map((hash, size) => ({hash, size}))
const isThere = ({size}: Content): boolean => size % 3 !== 0

describe('storedOf', () => {
    const asked: string[] = []
    const store = mock<BlobStore>({
        holds: async content => {
            asked.push(content.hash)
            // The answers come in another order than the questions.
            await sleep(content.size % 4)
            return isThere(content)
        },
    })
    beforeEach(() => asked.splice(0))

    it('gives what is held and what lacks in the order in which it was given', async () => {
        expect(await storedOf(store, contents)).toEqual({
            held: contents.filter(isThere), lacking: contents.filter(content => !isThere(content)),
        })
    })

    it('asks the store once for each, in the order of its folders', async () => {
        await storedOf(store, contents)
        expect(asked).toEqual(contents.map(({hash}) => hash).sort())
    })

    it('goes by size too: one hash with a wrong size lacks, whatever is said of the right one', async () => {
        const both = [{hash: 'aa', size: 3}, {hash: 'aa', size: 4}]
        expect(await storedOf(store, both)).toEqual({held: [both[1]], lacking: [both[0]]})
    })
})
