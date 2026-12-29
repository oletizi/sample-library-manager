import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {Occupancy} from "@/manager/occupancy"
import {NONE_SKIPPED, SkippedNames} from "@/manager/skipped-files"
import {LibraryPath, SampleId} from "@/manager/types"
import {cannotRead, hiddenBy, Unreadable} from "@/manager/unreadable"

/** The files of the folder that the library does not account for, and which a plan must leave room for. */
export class UnrecordedFiles {
    private readonly occupancy = new Occupancy()
    /** The sample a file belongs to that is edited, or may be; other files belong to none. */
    private readonly owners = new Map<string, SampleId>()
    private readonly edits = new Map<SampleId, LibraryPath[]>()
    readonly count: number
    /** What keeps it unknown whether there is a file at a path, or what it holds. */
    readonly hiddenBy: (path: LibraryPath) => Unreadable | undefined

    /** `skipped` is what other programs left: nothing may take its place either, or go into a folder of it that is closed. */
    constructor(scan: FolderScan, skipped: SkippedNames = NONE_SKIPPED) {
        this.hiddenBy = hiddenBy(scan.unreadable)
        const names = [...skipped.files, ...skipped.closedFolders, ...scan.unknown, ...scan.unsupported, ...scan.unreadable.map(each => each.path),
            ...[...scan.edited, ...scan.unjudged].map(each => each.path)]
        names.forEach(name => this.occupancy.add(name, name))
        this.count = names.length
        for (const {path, base} of scan.edited) {
            this.owners.set(path, base.id)
            const paths = this.edits.get(base.id)
            if (paths) {
                paths.push(path)
            } else {
                this.edits.set(base.id, [path])
            }
        }
        scan.unjudged.forEach(({path, base}) => this.owners.set(path, base.id))
    }

    /** Where the edited files of a sample are. */
    editsOf(id: SampleId): readonly LibraryPath[] {
        return this.edits.get(id) ?? []
    }

    /** Whether a file at this path would clash with one here, other than an edit of a sample that is moving. */
    blocks(path: LibraryPath, isMoving: (id: SampleId) => boolean): boolean {
        const hidden = this.hiddenBy(path)
        if (hidden && (hidden.kind === 'folder' || !this.owners.has(hidden.path))) {
            return true
        }
        for (const name of this.occupancy.others(path)) {
            const owner = this.owners.get(name)
            if (owner === undefined || !isMoving(owner)) {
                return true
            }
        }
        return false
    }

    /** Whether no file here clashes with this path; `self` is a file that does not count. */
    isFree(path: LibraryPath, self: string): boolean {
        return this.occupancy.isFree(path, self)
    }

    isBelowFile(path: LibraryPath, self: string): boolean {
        return this.occupancy.isBelowFile(path, self)
    }
}

/** Refuses to delete or replace samples whose files may have edits that nobody can see. */
export function requireReadable(scan: FolderScan, samples: ReadonlySet<SampleId>): void {
    const find = hiddenBy(scan.unreadable)
    const found = new Set(scan.unjudged.filter(({base}) => samples.has(base.id)).flatMap(({path}) => find(path) ?? []))
    if (found.size > 0) {
        throw cannotRead([...found])
    }
}

/** Refuses to delete samples that have unrecorded edits, listing the edited files, or may have some. */
export function requireNoEdits(scan: FolderScan, deleted: ReadonlySet<SampleId>): void {
    requireReadable(scan, deleted)
    const edited = scan.edited.filter(({base}) => deleted.has(base.id)).map(e => e.path)
    if (edited.length > 0) {
        throw new ManagerError('UNRECORDED_EDITS',
            `Record these edits first: ${edited.map(p => JSON.stringify(p)).join(', ')}`, edited)
    }
}
