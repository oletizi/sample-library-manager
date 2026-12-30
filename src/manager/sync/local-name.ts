/**
 * Names that end with ".local" are asked for in the local network itself. Nobody there answers that a machine has no IPv6
 * address, so macOS waits 5 s for one, at each connection for which ssh has a time limit.
 */
import {lookup} from "node:dns/promises"

/** Whether an IPv4 address is found for a host. */
export type IPv4Finder = (host: string) => Promise<boolean>

export const findIPv4: IPv4Finder = async host => {
    try {
        await lookup(host, {family: 4})
        return true
    } catch {
        // Whatever the cause is, ssh finds it too, and tells it better.
        return false
    }
}

const LOCAL_NAME = /(?:^|@)([^@]+\.local\.?)$/i

/** What ssh is told in addition for an address, so that it does not wait for what is not there. */
export async function optionsForName(address: string, hasIPv4: IPv4Finder): Promise<readonly string[]> {
    const host = LOCAL_NAME.exec(address)?.[1]
    return host !== undefined && await hasIPv4(host) ? ['-o', 'AddressFamily=inet'] : []
}
