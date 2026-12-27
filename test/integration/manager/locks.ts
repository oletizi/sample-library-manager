/** Files and folders that cannot be changed, as the owner or another program may leave them. */
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"

/** Makes something unmovable and returns what undoes that. */
export type Lock = (folder: string, name: string) => () => void

/** As the Finder's "Locked" does. Only macOS has it. */
export const lockFile: Lock = (folder, name) => {
    const file = path.join(folder, name)
    execFileSync('/usr/bin/chflags', ['uchg', file])
    return () => {
        execFileSync('/usr/bin/chflags', ['nouchg', file])
    }
}

/** Makes the folder that holds the file read-only, which does not stop root. */
export const closeFolder: Lock = (folder, name) => {
    const dir = path.dirname(path.join(folder, name))
    fs.chmodSync(dir, 0o555)
    return () => fs.chmodSync(dir, 0o755)
}

export const isRoot = process.getuid?.() === 0

/** The locks that work here, by what to call them. */
export const LOCKS: readonly (readonly [string, Lock])[] = [
    ...process.platform === 'darwin' ? [['a locked file', lockFile] as const] : [],
    ...isRoot ? [] : [['a file in a read-only folder', closeFolder] as const],
]
