/** What a machine has asked archives to read, seen from outside: only what an archive was asked for in the same sync may leave a store. */
import {CommandRunner} from "@/manager/process"
import {ContentHash} from "@/manager/types"

/** The question that `peer-link.ts` puts to another machine before audio goes. `program-hooks.js` looks for the same. */
const CONFIRM = / 'peer' 'confirm' /

export const isConfirm = (args: readonly string[]): boolean => args.some(arg => CONFIRM.test(arg))

/** The contents in what was sent with such questions. */
export const askedIn = (text: string): readonly ContentHash[] => [...text.matchAll(/\b[0-9a-f]{64}\b/g)].map(([hash]) => hash)

/** Runs everything as it is, and tells of the contents that are asked for. */
export function notingAsked(given: CommandRunner, tell: (contents: readonly ContentHash[]) => void): CommandRunner {
    return {
        run(command, args, options) {
            if (!isConfirm(args)) {
                return given.run(command, args, options)
            }
            // It can be read only once.
            const input = [...options?.input ?? []]
            tell(askedIn(input.map(String).join('')))
            return given.run(command, args, {...options, input})
        },
    }
}
