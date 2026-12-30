/** What this machine does when another one asks. */
import {mkdir} from "node:fs/promises"
import {knownDamage, withoutDamaged} from "@/manager/damaged-audio"
import {ManagerError, MARKS} from "@/manager/errors"
import {freeBytesOf} from "@/manager/file-cloner"
import {mapLimited} from "@/manager/files"
import {runGit} from "@/manager/journal/git"
import {badHistory, requireWhole} from "@/manager/journal/history-source"
import {inboxRef} from "@/manager/journal/passing-refs"
import {openParts} from "@/manager/library-parts"
import type {LibraryDeps} from "@/manager/sample-library"
import {Adoption, deliveredBy, takeIn} from "@/manager/sync/adoption"
import {Confirmation, readToConfirm} from "@/manager/sync/confirming"
import {RsyncVerb, serverArguments} from "@/manager/sync/rsync"
import {requireMark} from "@/manager/sync/store-mark"
import {Hello} from "@/manager/sync/types"
import {OUR_FORMAT, PROTOCOL, requireMachineId} from "@/manager/sync/wire"
import {Content} from "@/manager/types"

/**
 * `asker` is the ID of the machine that asks, as it says itself. Nothing here takes a lock, or two machines that sync at
 * the same time would refuse each other. The sample folder is not altered, nor what the library shows.
 */
export interface PeerService {
    /** JOURNAL_REFUSED if git could not hand on the whole history of this journal. */
    hello(asker: string): Promise<Hello>
    /**
     * By name and size: nothing gets into the store unchecked. Only what was found damaged before is read, and lacks if it still is. A list
     * of that which cannot be used is told on this machine, by all that its owner runs: the answer has no place for it.
     */
    lacking(contents: readonly Content[]): Promise<readonly Content[]>
    /** Checks what the asker has pushed to a ref of its inbox, and keeps it as received. It is not merged. */
    accept(asker: string, ref: string): Promise<void>
    /** Checks the audio that the asker has delivered, takes it into the store, and tells which of these contents that now holds. */
    adopt(asker: string, expected: readonly Content[]): Promise<Adoption>
    /**
     * Reads these contents, and tells which are sound. Of all that is asked here, only this shows that the asker can let go of its own.
     * `mark` is as for `readToConfirm`. PEER_FAILED if it is no name that `markFor` gives to the asker.
     */
    confirm(asker: string, mark: string, contents: readonly Content[]): Promise<Confirmation>
    /**
     * How to start rsync for the asker: the folder that the verb is about, which is made if it is not there, and the words.
     * PEER_FAILED if the words that the asker gives are not those of our own command.
     */
    rsync(asker: string, verb: RsyncVerb, words: readonly string[]): Promise<{folder: string; args: readonly string[]}>
}

const FILES_AT_ONCE = 8

export async function openPeerService(
    folder: string, deps: Pick<LibraryDeps, 'runner' | 'now' | 'freeBytes'>): Promise<PeerService> {
    const {runner, now, freeBytes = freeBytesOf} = deps
    const {layout, machine, journal, store} = await openParts(folder, runner, now)

    function requireOther(asker: string): void {
        requireMachineId(asker)
        if (asker === machine.id) {
            throw new ManagerError('PEER_FAILED', 'This machine has the same ID as the one that asks, so one of the two has a copy '
                + "of the other's library data. A copy cannot sync. It has to join the library instead, which gives it an ID of "
                + 'its own', [MARKS.sameId])
        }
    }

    async function requireShareable(): Promise<void> {
        await requireWhole(layout.journal)
        const bare = (await runGit(runner, layout.journal, ['rev-parse', '--is-bare-repository'])).toString().trim()
        if (bare !== 'true') {
            throw badHistory(`The journal at ${layout.journal} is not a journal alone: git does not take it for a bare one`,
                layout.journal)
        }
    }

    return {
        async hello(asker) {
            requireOther(asker)
            await requireShareable()
            const {id, name, archive, sharesBlocks} = machine
            return {
                protocol: PROTOCOL, format: OUR_FORMAT,
                library: await journal.firstChange(), head: await journal.head(),
                received: (await journal.received()).get(asker) ?? null,
                machine: {id, name, archive}, journal: layout.journal, inbox: inboxRef(asker, now()),
                freeBytes: await freeBytes(layout.data), sharesBlocks,
            }
        },
        async lacking(contents) {
            const sound = withoutDamaged(store, (await knownDamage(layout, store)).hashes)
            const held = await mapLimited(contents, FILES_AT_ONCE, content => sound.holds(content))
            return contents.filter((_, index) => !held[index])
        },
        async accept(asker, ref) {
            requireOther(asker)
            await journal.accept(ref, asker)
        },
        async adopt(asker, expected) {
            requireOther(asker)
            return takeIn(store, deliveredBy(layout, asker), expected)
        },
        async confirm(asker, mark, contents) {
            // A copy of the asker's own library would confirm what may be the asker's only audio.
            requireOther(asker)
            requireMark(mark, asker)
            return readToConfirm(layout, store, contents, mark)
        },
        async rsync(asker, verb, words) {
            requireOther(asker)
            const args = serverArguments(verb, words)
            const folder = verb === 'rsync-out' ? layout.store : deliveredBy(layout, asker)
            await mkdir(folder, {recursive: true})
            return {folder, args}
        },
    }
}
