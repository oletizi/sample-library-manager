/** Numbers that look random but are the same for the same seed. */
export interface Random {
    /** A whole number from 0 up to the limit, without it. */
    below(limit: number): number
    chance(probability: number): boolean
    pick<T>(items: readonly T[]): T
}

export function createRandom(seed: number): Random {
    let value = seed
    const next = (): number => {
        value = (value + 0x6D2B79F5) | 0
        let mixed = Math.imul(value ^ (value >>> 15), 1 | value)
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
    }
    const below = (limit: number): number => Math.floor(next() * limit)
    return {below, chance: probability => next() < probability, pick: items => items[below(items.length)]}
}
