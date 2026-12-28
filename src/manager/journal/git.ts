import {CommandRunner, RunOptions} from "@/manager/process"

/** What update-ref is to find where a ref does not exist yet. */
export const NO_COMMIT = '0'.repeat(40)

/** For a git that asks another machine: when it is stopped, and what its failure is. */
export type GitLimits = Pick<RunOptions, 'maxMs' | 'endsAll' | 'failure'>

/** Runs git on one journal. */
export interface Git {
    run(args: readonly string[], input?: Iterable<string | Buffer>, env?: Record<string, string>, limits?: GitLimits): Promise<Buffer>

    text(args: readonly string[]): Promise<string>
}

/**
 * Every git call goes through here, so that none can run a hook, whatever the journal's config says, or be given
 * something else in the place of what was recorded.
 */
export function runGit(runner: CommandRunner, dir: string | null, args: readonly string[],
                       input?: Iterable<string | Buffer>, env?: Record<string, string>, limits: GitLimits = {}): Promise<Buffer> {
    const where = dir === null ? [] : [`--git-dir=${dir}`]
    return runner.run('git', [...where, '-c', 'core.hooksPath=/dev/null', ...args],
        {...limits, ...input === undefined ? {} : {input}, env: {...env, GIT_NO_REPLACE_OBJECTS: '1'}})
}

export function createGit(runner: CommandRunner, dir: string): Git {
    return {
        run: (args, input, env, limits) => runGit(runner, dir, args, input, env, limits),
        text: async args => (await runGit(runner, dir, args)).toString(),
    }
}

/** Splits `cat-file --batch` output; a missing object has no bytes. */
export function* batchObjects(out: Buffer): Generator<Buffer | null> {
    let at = 0
    while (at < out.length) {
        const end = out.indexOf('\n', at)
        const header = out.toString('utf8', at, end)
        at = end + 1
        if (header.endsWith(' missing')) {
            yield null
            continue
        }
        const size = Number(header.slice(header.lastIndexOf(' ') + 1))
        yield out.subarray(at, at + size)
        at += size + 1
    }
}
