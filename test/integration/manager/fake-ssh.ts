/** A stand-in for ssh: it notes its arguments, and runs the command here through a shell, as sshd would there. */
import fs from "node:fs"
import path from "node:path"

export interface FakeSsh {
    /** The command to give as `ssh`, with an option of its own. */
    readonly words: readonly string[]
    /** What it was given each time, without its own option. */
    calls(): readonly (readonly string[])[]
}

/** The path of the program has a space and a quote in it, since the owner's can. */
export function createFakeSsh(root: string): FakeSsh {
    const dir = path.join(root, "the owner's tools")
    const log = path.join(dir, 'calls')
    const file = path.join(dir, 'ssh')
    fs.mkdirSync(dir, {recursive: true})
    // Only the environment of a new login reaches the command, and nothing that git has set here.
    fs.writeFileSync(file, `#!/bin/sh
for word; do printf '%s\\0' "$word"; done >> "$(dirname "$0")/calls"
printf '\\n\\0' >> "$(dirname "$0")/calls"
for last; do :; done
exec env -i PATH="$PATH" HOME=/nowhere GIT_PROTOCOL="$GIT_PROTOCOL" sh -c "$last"
`, {mode: 0o755})
    const own = ['-F', path.join(dir, 'config')]
    return {
        words: [file, ...own],
        calls() {
            if (!fs.existsSync(log)) {
                return []
            }
            return fs.readFileSync(log, 'utf8').split('\n\0').slice(0, -1).map(call => {
                const words = call.split('\0').slice(0, -1)
                expect(words.slice(0, own.length)).toEqual(own)
                return words.slice(own.length)
            })
        },
    }
}
