import {seedsFrom} from "./seeds"

const NAME = 'TEST_OF_SEEDS'

afterEach(() => {
    delete process.env[NAME]
})

it('gives the first seed and the count', () => {
    expect(seedsFrom(NAME, '1:400')).toEqual([1, 400])
    process.env[NAME] = '1001:20'
    expect(seedsFrom(NAME, '1:400')).toEqual([1001, 20])
})

it.each(['', '5', '5:', ':5', '1:0', '1:-5', '1-5', 'a:b', '1:5:9', '1:5 ', '1:1e3'])('throws for %j', given => {
    process.env[NAME] = given
    expect(() => seedsFrom(NAME, '1:400')).toThrow(NAME)
})
