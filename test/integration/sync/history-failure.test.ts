/** Whose trouble it is when git fails that exchanges history with another machine: only our own ends a sync. */
import {FailedRun} from "@/manager/process"
import {historyFailure} from "@/manager/sync/ssh"

const PEER = {address: 'studio', program: '/srv/sample-library'}
const GONE = ['fatal: Could not read from remote repository.', '', 'Please make sure you have the correct access rights',
    'and the repository exists.']

function failureOf(direction: 'fetch' | 'push', lines: readonly string[], more: Partial<FailedRun> = {}) {
    const {failure} = historyFailure(PEER, direction, 1_800_000)
    const failed = {status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from(lines.join('\n')), isTooMuch: false, isTooLate: false, ...more}
    const error = failure?.(failed)
    return error === null ? 'ours' : error
}

describe('a git that failed', () => {
    it.each([
        ['ssh: connect to host studio port 22: Connection refused', ...GONE],
        ['Connection closed by 127.0.0.1 port 22', ...GONE],
        ['client_loop: send disconnect: Broken pipe', 'fatal: the remote end hung up unexpectedly'],
        ['fetch-pack: unexpected disconnect while reading sideband packet', 'fatal: early EOF', 'fatal: fetch-pack: invalid index-pack output'],
        GONE,
    ].map(lines => [lines]))('has lost the connection: %j', lines => {
        expect(failureOf('fetch', lines)).toMatchObject({code: 'UNREACHABLE', message: expect.stringContaining('studio')})
        expect(failureOf('push', lines)).toMatchObject({code: 'UNREACHABLE'})
    })

    it('took too long, and says for how long it was waited', () => {
        expect(failureOf('push', [], {status: null, isTooLate: true}))
            .toMatchObject({code: 'UNREACHABLE', message: expect.stringMatching(/studio.*30 minutes/)})
    })

    it('did not find git there', () => {
        for (const line of ['env: git: No such file or directory', 'env: ‘git’: No such file or directory', 'zsh:1: command not found: git']) {
            expect(failureOf('fetch', [line, ...GONE])).toMatchObject({code: 'PEER_FAILED', message: expect.stringContaining('do not find git')})
        }
    })

    it.each([
        ["fatal: '/srv/journal' does not appear to be a git repository", ...GONE],
        ["fatal: detected dubious ownership in repository at '/srv/journal'", ...GONE],
        ['remote: fatal: unable to create thread: Resource temporarily unavailable', 'error: remote unpack failed: unpack-objects abnormal exit'],
        ['remote: error: unable to write file: No space left on device', 'error: remote unpack failed: unable to create temporary object directory'],
    ].map(lines => [lines]))('failed on the other machine: %j', lines => {
        expect(failureOf('push', lines)).toMatchObject({code: 'PEER_FAILED', message: expect.stringContaining('studio')})
    })

    it.each([
        ['error: unable to write file ./objects/ab/cd: No space left on device', 'fatal: unpack-objects failed'],
        ["error: cannot lock ref 'refs/tmp/1': Unable to create '/lib/journal/refs/tmp/1.lock': Read-only file system"],
        ['error: insufficient permission for adding an object to repository database ./objects', 'fatal: failed to write object'],
    ].map(lines => [lines]))('failed on this machine: %j', lines => {
        expect(failureOf('fetch', lines)).toBe('ours')
    })

    it('leaves it to the journal to tell of a history that cannot be read, and takes one of ours for our trouble', () => {
        expect(failureOf('fetch', ['remote: fatal: loose object 12 is corrupt', 'fatal: early EOF'])).toBe('ours')
        expect(failureOf('push', ['error: unable to read 12ab', 'fatal: the remote end hung up unexpectedly'])).toBe('ours')
    })
})
