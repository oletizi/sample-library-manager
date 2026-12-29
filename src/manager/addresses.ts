/** What may be given to ssh, rsync and the shell of another machine. */
import {ManagerError} from "@/manager/errors"

/**
 * A host, or a user and a host. Neither begins with "-", which SSH would take for an option, also when rsync has split
 * the two; and nothing that a shell or rsync reads as more than a name.
 */
const ADDRESS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(@[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/
/** The other machine's shell runs this, so it holds no quote, expansion or second command. */
const PROGRAM = /^[A-Za-z0-9_~./][A-Za-z0-9_ ~./@%+=:,-]*$/

/** A word as a shell takes it, whatever is in it. */
export function shellWord(word: string): string {
    return `'${word.replace(/'/g, `'\\''`)}'`
}

export function requireAddress(address: string): void {
    if (!ADDRESS.test(address)) {
        throw new ManagerError('PEER_FAILED', `Not an address that can be used: ${JSON.stringify(address)}. Use a host `
            + 'from your SSH config, where the user, port and key can be set', [address])
    }
}

export function requireProgram(program: string): void {
    if (!PROGRAM.test(program)) {
        throw new ManagerError('PEER_FAILED', `Not a program that can be used: ${JSON.stringify(program)}. Put a small `
            + 'script on the other machine that starts sample-library, and give the path of that', [program])
    }
}
