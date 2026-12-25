/** The first seed and how many to run, from a variable such as MERGE_SEEDS=first:count. */
export function seedsFrom(variable: string, usual: string): readonly [first: number, count: number] {
    const given = process.env[variable] ?? usual
    const [, first, count] = /^(\d{1,9}):([1-9]\d{0,8})$/.exec(given) ?? []
    // Anything else would run no seed at all, and pass.
    if (count === undefined) {
        throw new Error(`${variable} is to be first:count, such as ${usual}, not ${JSON.stringify(given)}`)
    }
    return [Number(first), Number(count)]
}
