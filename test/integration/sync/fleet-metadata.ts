/** What other programs leave in the folders of a random session. It has to stay there as it is, and to come into nobody's history. */
import fs from "node:fs"
import path from "node:path"
import {Random} from "../manager/random"
import {hashOf} from "../manager/sample-folder"
import {Fleet, Station} from "./fleet"
import {touches} from "./fleet-excuses"
import {samples, versions} from "./fleet-reading"

/** Beside a sample, or instead of it once that has gone. */
const NAMES: readonly ((base: string) => string)[] = [
    base => `${base}.asd`, base => `._${base}`, () => 'Thumbs.db', () => 'PAResources/image/logo.png', () => 'Ableton Project Info/Project8_1.cfg',
]

/** `random` is not that of the session, so that what else a seed does stays the same as far as it can. */
export function createLittering(random: Random): (station: Station) => string | null {
    let made = 0
    return ({lab, known: {metadata}}) => {
        const shown = samples(lab).map(({path: name}) => name).filter(name => lab.has(name)).sort()
        if (shown.length === 0) {
            return null
        }
        const {dir, base} = path.posix.parse(random.pick(shown))
        const name = path.posix.join(dir, random.pick(NAMES)(base))
        const content = `metadata ${++made}`
        // On a disk that takes no notice of letter case, the file can be there by another name, which it keeps.
        const there = lab.has(name) ? [...metadata.keys()].find(other => other.toLowerCase() === name.toLowerCase()) : undefined
        // Such a program writes its file anew too.
        lab.write(name, content)
        metadata.set(there ?? name, content)
        return name
    }
}

/** After every step: each is there, byte for byte, and no machine has it as audio, now or ever. */
export function checkMetadata({stations}: Pick<Fleet, 'stations'>): void {
    const made = new Set(stations.flatMap(({known: {metadata}}) => [...metadata.values()].map(hashOf)))
    for (const {name, lab, known: {metadata}} of stations) {
        const altered = [...metadata].filter(([at, content]) => !lab.has(at) || lab.read(at) !== content).map(([at]) => at)
        expect({name, altered}).toEqual({name, altered: []})
        expect({name, recorded: [...versions(lab)].filter(hash => made.has(hash))}).toEqual({name, recorded: []})
    }
}

/** The owner takes away what keeps a sample out of the folder. */
export function clearTheWay({lab, known: {metadata}}: Station): void {
    const shown = samples(lab)
    for (const at of [...metadata.keys()].filter(name => shown.some(({path: wanted}) => touches(name, wanted)))) {
        fs.rmSync(path.join(lab.folder, at))
        metadata.delete(at)
    }
}
