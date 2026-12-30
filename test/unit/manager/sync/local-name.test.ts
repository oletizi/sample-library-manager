/** A Mac waits 5 s for the IPv6 address of a machine in the local network that has none. Ssh is told not to look for one. */
import {ManagerError} from "@/manager/errors"
import {CommandRunner} from "@/manager/process"
import {optionsForName} from "@/manager/sync/local-name"
import {createPeerLink, PeerLink} from "@/manager/sync/peer-link"

const IPV4_ONLY = ['-o', 'AddressFamily=inet']
const ASKER = '6d7d30a8-856f-47ae-a8ed-b0fbcb0b5e83'

/** Notes what is looked up. */
function lookup(isFound: boolean): {hasIPv4: (host: string) => Promise<boolean>; asked: string[]} {
    const asked: string[] = []
    return {asked, hasIPv4: async host => {
        asked.push(host)
        return isFound
    }}
}

it.each([['studio.local', 'studio.local'], ['me@studio.local', 'studio.local'], ['Studio.LOCAL', 'Studio.LOCAL'],
    ['studio.local.', 'studio.local.']])('%s with an IPv4 address is reached by that', async (address, host) => {
    const {asked, hasIPv4} = lookup(true)
    expect(await optionsForName(address, hasIPv4)).toEqual(IPV4_ONLY)
    expect(asked).toEqual([host])
})

it('one without an IPv4 address is left to ssh', async () => {
    expect(await optionsForName('studio.local', lookup(false).hasIPv4)).toEqual([])
})

it.each(['studio', 'studio.example.com', 'local', 'studio.localhost', '192.0.2.1', 'studio.local@other'])(
    '%s is left to ssh and not looked up', async address => {
        const {asked, hasIPv4} = lookup(true)
        expect(await optionsForName(address, hasIPv4)).toEqual([])
        expect(asked).toEqual([])
    })

describe('a link', () => {
    const calls: (readonly string[])[] = []
    const runner: CommandRunner = {
        run: async (_, args) => {
            calls.push(args)
            throw new ManagerError('UNREACHABLE', 'not here')
        },
    }
    const linkTo = (address: string, hasIPv4: (host: string) => Promise<boolean>): PeerLink =>
        createPeerLink({address, program: 'sample-library'}, ASKER, {runner, ssh: ['ssh'], hasIPv4})

    it('uses it for each question and for rsync and git, looks once, and keeps the limit for connecting', async () => {
        const {asked, hasIPv4} = lookup(true)
        const link = linkTo('studio.local', hasIPv4)
        await expect(link.hello()).rejects.toThrow('not here')
        await expect(link.accept('x')).rejects.toThrow('not here')
        expect(calls).toHaveLength(2)
        for (const words of [...calls, await link.ssh()]) {
            expect(words[words.indexOf('AddressFamily=inet') - 1]).toBe('-o')
            expect(words).toContain('ConnectTimeout=10')
        }
        expect(asked).toEqual(['studio.local'])
    })

    it('leaves any other name as it is', async () => {
        expect((await linkTo('studio', lookup(true).hasIPv4).ssh()).join(' ')).not.toContain('AddressFamily')
    })
})
