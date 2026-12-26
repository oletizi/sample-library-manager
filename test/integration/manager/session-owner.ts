/** An owner in the random sessions, who writes and removes files without telling the library. */
import fs from "node:fs"
import path from "node:path"
import {Random} from "./random"
import {hashOf} from "./sample-folder"
import {recordedContents, Station, Tally} from "./session-checks"
import {writeAsOwner} from "./session-origins"

export const FOLDERS = ['', 'A', 'A/B', 'C']
export const NAMES = ['k.wav', 'l.wav', 'm', 'B']

/** Each call does one thing at random. `made` counts the contents, so that no two are alike by accident. */
export function createOwner(random: Random, made: {count: number}, station: Station, tally: Tally): () => Promise<void> {
    const {lab, precious, secret, removed} = station

    /** The owner destroys what a file holds, unless it is recorded or elsewhere. */
    async function giveUp(name: string): Promise<void> {
        const content = lab.read(name)
        const elsewhere = Object.entries(lab.snapshot()).some(([other, held]) => other !== name && held === content)
        // Audio that was stored for a change that was never recorded does not count.
        if (!elsewhere && !(await recordedContents(lab)).has(hashOf(content))) {
            precious.delete(content)
        }
    }

    function hasRoom(name: string): boolean {
        const parents = name.split('/').slice(0, -1).map((_, index, all) => all.slice(0, index + 1).join('/'))
        return !lab.has(name)
            && parents.every(dir => !lab.has(dir) || fs.statSync(path.join(lab.folder, dir)).isDirectory())
    }

    /** Writes over a file. */
    async function edit(name: string, content: string, isSecret = false): Promise<void> {
        await giveUp(name)
        await writeAsOwner(station, tally, name, content, () => isSecret ? lab.editSecretly(name, content) : lab.write(name, content))
        if (isSecret) {
            secret.add(content)
            tally.secret++
        }
        precious.add(content)
    }

    return async () => {
        const present = Object.keys(lab.snapshot())
        const kind = random.below(9)
        if (kind === 8) {
            const content = `alike ${++made.count} by the owner`
            for (const name of present.filter(() => random.chance(0.5))) {
                await edit(name, content)
            }
        } else if (kind < 5 && present.length > 0) {
            const name = random.pick(present)
            const {length} = lab.read(name)
            const isSecret = kind === 0 && length > 5
            await edit(name, isSecret ? `${++made.count}`.padStart(length, 's') : `edit ${++made.count} by the owner`, isSecret)
        } else if (kind === 5 && present.length > 0) {
            const name = random.pick(present)
            await giveUp(name)
            lab.remove(name)
            removed.add(name)
        } else {
            const name = path.posix.join(random.pick(FOLDERS), random.pick(NAMES))
            if (hasRoom(name)) {
                const content = `new ${++made.count} by the owner`
                await writeAsOwner(station, tally, name, content, () => lab.write(name, content))
                precious.add(content)
            }
        }
    }
}
