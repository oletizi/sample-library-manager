/** Changes that git can store, and that git fsck finds fault with. */
import {runner, Station} from "./journal-lab"

const SOUND = 'x <x@machine.invalid> 0 +0000'

export async function store(station: Station, type: 'commit' | 'tree', content: string | Buffer): Promise<string> {
    const out = await runner.run('git', [`--git-dir=${station.dir}`, 'hash-object', '-t', type, '-w', '--stdin', '--literally'],
        {input: [content]})
    return out.toString().trim()
}

/** Puts a change with this root folder on the branch. */
export async function commitTree(station: Station, tree: string, who = SOUND): Promise<string> {
    const id = await store(station, 'commit', `tree ${tree}\nparent ${await station.journal.head()}\nauthor ${who}\n`
        + `committer ${who}\n\n${JSON.stringify(station.meta('edit'))}\n`)
    await station.git(['update-ref', 'refs/heads/main', id])
    return id
}

/** Puts a change on the branch that alters nothing but how one entry of the root folder is written. */
async function rewriteEntry(station: Station, from: string, to: string): Promise<string> {
    const raw = await runner.run('git', [`--git-dir=${station.dir}`, 'cat-file', 'tree', 'main^{tree}'])
    const text = raw.toString('latin1')
    if (!text.includes(from)) {
        throw new Error(`No entry ${from}`)
    }
    return commitTree(station, await store(station, 'tree', Buffer.from(text.replace(from, to), 'latin1')))
}

export const MALFORMED = {
    /** An error to git, whatever it is asked. */
    'an author without an address': async (station: Station) =>
        commitTree(station, await station.git(['rev-parse', 'main^{tree}']), 'x 0 +0000'),
    /** Only a warning to fsck. */
    'a mode with a zero before it': (station: Station) => rewriteEntry(station, '40000 records', '040000 records'),
    /** Git lets this pass even when it is strict, and only says so. */
    'a file mode that git does not use': (station: Station) => rewriteEntry(station, '100644 format', '100600 format'),
}

/** Puts a change on the branch with settings for submodules, of which git quotes the URL as it finds fault with it. */
export async function commitUrl(station: Station, url: string): Promise<string> {
    const quoted = url.replace(/\n/g, '\\n')
    const blob = await station.git(['hash-object', '-w', '--stdin'], `[submodule "a"]\n\tpath = a\n\turl = "${quoted}"\n`)
    const raw = await runner.run('git', [`--git-dir=${station.dir}`, 'cat-file', 'tree', 'main^{tree}'])
    return commitTree(station, await store(station, 'tree',
        Buffer.concat([Buffer.from('100644 .gitmodules\0'), Buffer.from(blob, 'hex'), raw])))
}
