/** Which audio a machine needs of the library: that of the samples that belong there. An archive needs everything, whatever belongs there. */
import {Part, partOf, RulesSource} from "@/manager/holding/part"
import {Journal} from "@/manager/journal/git-journal"
import {SampleVersions} from "@/manager/journal/journal-reader"
import {ShownSamples} from "@/manager/merge/types"
import {contentsOf} from "@/manager/sync/contents"
import {Content, SampleId, SampleRecord} from "@/manager/types"

const unique = (contents: Iterable<Content>): readonly Content[] =>
    contentsOf(new Map(Array.from(contents, ({hash, size}) => [hash, size])))

/** What the samples that belong there have now, and what machines gave them without knowing of one another. */
export function neededBy(part: Part, {records, conflicts}: ShownSamples): readonly Content[] {
    return unique(part.of(records).flatMap(({id, content}) => [content, ...(conflicts.get(id)?.content ?? []).map(({value}) => value)]))
}

/** Every version of all that belongs there. What is deleted, or shown no longer, belongs where it was last. */
export function versionsBy(part: Part, records: ReadonlyMap<SampleId, SampleRecord>, samples: ReadonlyMap<SampleId, SampleVersions>): readonly Content[] {
    return unique([...samples].filter(([id, {lastPath}]) => part.holds(records.get(id)?.path ?? lastPath))
        .flatMap(([, {contents}]) => contentsOf(contents)))
}

/** Every version of everything. */
export const allVersionsOf = (samples: ReadonlyMap<SampleId, SampleVersions>): readonly Content[] =>
    unique([...samples.values()].flatMap(({contents}) => contentsOf(contents)))

/** What a machine needs as of our own head. */
export async function neededNow(journal: RulesSource & Pick<Journal, 'head' | 'records' | 'conflicts'>, machine: string): Promise<readonly Content[]> {
    const head = await journal.head()
    const records = await journal.records(head)
    return neededBy(await partOf(journal, machine, head, records), {records, conflicts: await journal.conflicts(head)})
}
