/** What may be given to ssh, rsync and the shell of another machine. */
import {ManagerError} from "@/manager/errors"

/**
 * A host, or a user and a host. Neither begins with "-", which SSH would take for an option, also when rsync has split
 * the two; and nothing that a shell or rsync reads as more than a name.
 */
const ADDRESS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(@[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/
/**
 * The other machine's shell runs this, so it holds no expansion or second command. Quotes come in pairs, and hold only what may also
 * stand outside them. A "~" at the start means the home folder only without quotes.
 */
const PROGRAM = /^(?=["']?[A-Za-z0-9_./]|~)(?:[A-Za-z0-9_ ~./@%+=:,-]|"[A-Za-z0-9_ ~./@%+=:,-]+"|'[A-Za-z0-9_ ~./@%+=:,-]+')+$/
/** A word of that, in which spaces stand only in quotes. */
const PROGRAM_WORD = /(?:[^ "']|"[^"]*"|'[^']*')+/g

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
        throw new ManagerError('PEER_FAILED', `Not a program that can be used: ${program === '' ? 'nothing was given' : program}. Put a `
            + 'path with spaces in quotes, such as: --program \'/opt/node/bin/node "/srv/my apps/dist/cli/main.js"\'. If it has other '
            + 'special characters, put a small script on the other machine that starts sample-library, and give the path of that', [program])
    }
}

/**
 * The same for a shell, without quotes: Apple's rsync takes the command that it is given apart at spaces, drops the quotes, and
 * gives ssh the words, which puts one space between them again. Rsync 3 passes it on as it is.
 */
export function programForRsync(program: string): string {
    return program.replace(/"([^"]*)"|'([^']*)'/g, (_, double?: string, single?: string) => (double ?? single ?? '').replace(/[ ~]/g, '\\$&'))
}

/** The words that the other machine's shell makes of a program that can be used, without their quotes. */
export function programWords(program: string): readonly string[] {
    return (program.match(PROGRAM_WORD) ?? []).map(word => word.replace(/["']/g, ''))
}
