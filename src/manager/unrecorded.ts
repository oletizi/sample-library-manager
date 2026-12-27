import {ManagerError} from "@/manager/errors"
import {FolderScan} from "@/manager/folder-scanner"
import {Occupancy} from "@/manager/occupancy"
import {LibraryPath, SampleId} from "@/manager/types"

/** The files of the folder that the library does not account for, and which a plan must leave room for. */
export class UnrecordedFiles {
    private readonly occupancy = new Occupancy()
    /** The sample an edited file belongs to; other files belong to none. */
    private readonly owners = new Map<string, SampleId>()
    private readonly edits = new Map<SampleId, LibraryPath[]>()
    readonly count: number

    constructor(scan: FolderScan) {
        const names = [...scan.unknown, ...scan.unsupported, ...scan.edited.map(e => e.path)]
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
    }

    /** Where the edited files of a sample are. */
    editsOf(id: SampleId): readonly LibraryPath[] {
        return this.edits.get(id) ?? []
    }

    /** Whether a file at this path would clash with one here, other than an edit of a sample that is moving. */
    blocks(path: LibraryPath, isMoving: (id: SampleId) => boolean): boolean {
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

/** Refuses to delete samples that have unrecorded edits, listing the edited files. */
export function requireNoEdits(scan: FolderScan, deleted: ReadonlySet<SampleId>): void {
    const edited = scan.edited.filter(({base}) => deleted.has(base.id)).map(e => e.path)
    if (edited.length > 0) {
        throw new ManagerError('UNRECORDED_EDITS',
            `Record these edits first: ${edited.map(p => JSON.stringify(p)).join(', ')}`, edited)
    }
}
