/** A random session with a bit of everything that can go wrong. How to run others is told in `session-runs.ts`. */
import {testSessions} from "./session-runs"

testSessions(__filename, {
    // It has to fail without the hash check on arrival, if an unrecorded edit is overwritten, if the history goes before the audio, and if a
    // version gets lost.
    seed: 405,
    only: ['editBoth', 'leaveEditOfDeleted', 'killedThere', 'damagedOnTheWay', 'outAndIn'],
    chosenFor: ['killed there', 'damaged on the way', 'unrecorded at the end', 'conflicts', 'files of other programs at the end',
        'audio let go of', 'undone or redone without the audio'],
})
