/** What a measurement prints: rows of a Markdown table, each as soon as it is known. Progress goes to stderr. */

export const say = (text: string): void => void process.stderr.write(`${text}\n`)

/** The most memory that this process has had, in MiB. Node gives it in kibibytes on macOS and on Linux. */
export const peakMemory = (): string => (process.resourceUsage().maxRSS / 1024).toFixed(0)

/** What two values differ in, or null. */
export function unequal(found: unknown, wanted: unknown): string | null {
    const [a, b] = [JSON.stringify(found), JSON.stringify(wanted)]
    return a === b ? null : `found ${a}, wanted ${b}`
}

export function row(...cells: readonly string[]): void {
    process.stdout.write(`| ${cells.join(' | ')} |\n`)
}

/** A column with a number that is read after each step. */
export interface Gauge {
    readonly title: string
    read(): string
}

export const PROGRAM_MEMORY: Gauge = {title: 'peak memory so far (MiB)', read: peakMemory}

export interface Report {
    /** Prints the head of the table. */
    begin(): void
    /** Does the work, and prints how long it took as soon as it is done. Judging the result is not timed. */
    step<T>(name: string, work: () => Promise<T>, judge: (result: T) => string | Promise<string>, limit?: number): Promise<T>
    /** Prints the result of a comparison that is not timed. */
    compare(name: string, work: () => Promise<string | null>): Promise<void>
    /** Notes a comparison that failed, and says how it went. */
    verdict(what: string, difference: string | null): string
    /** Says how all comparisons went, and has the process exit 1 if any failed. */
    finish(): void
}

export function createReport(gauges: readonly Gauge[]): Report {
    const failures: string[] = []

    function verdict(what: string, difference: string | null): string {
        if (difference === null) {
            return 'as expected'
        }
        failures.push(`${what}: ${difference}`)
        return 'NOT AS EXPECTED'
    }

    return {
        verdict,
        begin(): void {
            row('step', 'seconds', ...gauges.map(({title}) => title), 'result')
            row('---', '---:', ...gauges.map(() => '---:'), '---')
        },
        async step(name, work, judge, limit) {
            say(`${name}...`)
            const from = process.hrtime.bigint()
            const result = await work()
            const seconds = Number(process.hrtime.bigint() - from) / 1e9
            const over = limit !== undefined && seconds > limit ? `; OVER the limit of ${limit} s` : ''
            const read = gauges.map(gauge => gauge.read())
            row(name, seconds.toFixed(2), ...read, `${await judge(result)}${over}`)
            return result
        },
        async compare(name, work) {
            say(`${name}...`)
            const difference = await work()
            row(name, '-', ...gauges.map(gauge => gauge.read()), verdict(name, difference))
        },
        finish(): void {
            if (failures.length > 0) {
                process.stdout.write(`\nFAILED:\n${failures.map(failure => `- ${failure}\n`).join('')}`)
                process.exitCode = 1
            } else {
                process.stdout.write('\nAll comparisons passed.\n')
            }
        },
    }
}
