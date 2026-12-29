/** What must hold after every projection, for the random test. */
import fs from "node:fs"
import path from "node:path"
import {DiskFile, listFolder, locate} from "@/manager/folder-scanner"
import {NOTHING_FOLLOWED} from "@/manager/skipped-files"
import {FolderState} from "@/manager/folder-state"
import {pathKey} from "@/manager/paths"
import {Projection} from "@/manager/projector"
import {LibraryPath, SampleId, SampleRecord} from "@/manager/types"
import {hashOf, SampleFolder} from "./sample-folder"

/** What the test knows, which grows as it goes on. */
export interface Known {
    readonly lab: SampleFolder
    readonly records: ReadonlyMap<SampleId, SampleRecord>
    /** Inodes of files that hold an unrecorded edit made to several samples, with that content. */
    readonly alike: Map<number, string>
    /** Lower-case paths where the owner removed a file. */
    readonly cleared: ReadonlySet<string>
    /** Contents whose stored copy is damaged. */
    readonly damaged: ReadonlySet<string>
    /** Whether the owner wrote this content at this path. */
    readonly isOwn: (name: string, content: string) => boolean
}

export interface ProjectionChecks {
    checkFolder(entries: FolderState['entries'], located: ReadonlyMap<LibraryPath, DiskFile>): void
    checkKept(name: LibraryPath, entries: FolderState['entries'], located: ReadonlyMap<LibraryPath, DiskFile>): void
    checkEntries(result: Projection): Promise<Map<LibraryPath, DiskFile>>
}

export const filesOf = (lab: SampleFolder): string[] =>
    fs.readdirSync(lab.folder, {recursive: true, encoding: 'utf8'})
        .filter(name => fs.lstatSync(path.join(lab.folder, name)).isFile()).sort()

export const inodeOf = (lab: SampleFolder, name: string): number => fs.statSync(path.join(lab.folder, name)).ino

export function createProjectionChecks({lab, records, alike, cleared, damaged, isOwn}: Known): ProjectionChecks {
    /** Nothing is in the folder but the samples' files, what the owner put there, and recovered copies. */
    function checkFolder(entries: FolderState['entries'], located: ReadonlyMap<LibraryPath, DiskFile>): void {
        const tracked = new Set([...located.values()].map(file => file.name))
        for (const name of filesOf(lab).filter(name => !tracked.has(name) && !name.includes('(recovered'))) {
            const content = lab.read(name)
            expect({name, content, isOwn: isOwn(name, content)}).toEqual({name, content, isOwn: true})
        }
        for (const [name, {id, hash}] of entries) {
            const file = located.get(name)
            if (file && (records.get(id)?.deleted ?? true)) {
                // Only an edit may remain of a deleted sample, or what the store has lost.
                const content = lab.read(file.name)
                expect({name, content, mayStay: hashOf(content) !== hash || damaged.has(content)})
                    .toEqual({name, content, mayStay: true})
            }
        }
    }

    /** A path is reported only if it does not hold what the journal wants, for a reason. */
    function checkKept(
        name: LibraryPath, entries: FolderState['entries'], located: ReadonlyMap<LibraryPath, DiskFile>): void {
        if (name.includes('(recovered')) {
            // Unless the owner has removed it since.
            expect({name, known: lab.has(name) || cleared.has(name.toLowerCase())}).toEqual({name, known: true})
            return
        }
        const item = [...records.values()].find(each => !each.deleted && each.path === name)
        const entry = entries.get(name)
        if (item && entry?.id === item.id) {
            // The sample's own file, but of an older version, and edited or not to be replaced.
            const content = lab.read(located.get(name)?.name ?? name)
            expect({name, content, isOld: entry.hash !== item.content.hash}).toEqual({name, content, isOld: true})
            expect({name, content, mayStay: hashOf(content) !== entry.hash || damaged.has(content)})
                .toEqual({name, content, mayStay: true})
            return
        }
        const key = pathKey(name)
        // An empty folder of the owner's stays too.
        const inTheWay = lab.has(name) || filesOf(lab).map(pathKey)
            .some(other => other === key || other.startsWith(`${key}/`) || key.startsWith(`${other}/`))
        expect({name, inTheWay}).toEqual({name, inTheWay: true})
    }

    /** Every entry has a file and a sample of its own, and what is not where it should be is reported. */
    async function checkEntries({state: {entries}, kept}: Projection): Promise<Map<LibraryPath, DiskFile>> {
        expect(lab.asideFiles()).toEqual([])
        const ids = [...entries.values()].map(entry => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        const located = locate((await listFolder(lab.folder, NOTHING_FOLLOWED)).files, entries.keys())
        expect(located.size).toBe(entries.size)
        for (const [name, {id}] of entries) {
            const item = records.get(id)
            const isRight = item !== undefined && !item.deleted && item.path === name
            const content = lab.read(located.get(name)?.name ?? name)
            const isOld = hashOf(content) === entries.get(name)?.hash
            if (isOld) {
                // The journal wanted this content at this very path, so the file is a sample's own now.
                alike.delete(inodeOf(lab, located.get(name)?.name ?? name))
            }
            const isTold = kept.includes(name) || (item !== undefined && !item.deleted && kept.includes(item.path))
            expect({name, content, isTold: isRight || !isOld || isTold}).toEqual({name, content, isTold: true})
        }
        for (const {id, path: name} of [...records.values()].filter(item => !item.deleted)) {
            expect({name, isTold: entries.get(name)?.id === id || kept.includes(name)}).toEqual({name, isTold: true})
        }
        return located
    }

    return {checkFolder, checkKept, checkEntries}
}
