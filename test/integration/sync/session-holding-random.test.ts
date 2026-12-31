/** A random session in which folders are taken, given up and moved, and their audio is let go of. `session-runs.ts` tells how to run others. */
import {testSessions} from "./session-runs"

testSessions(__filename, {
    // It has to fail if audio goes without an archive having read its own copy, or having been asked at all; if what may go is not looked for
    // anew after that; if what an unrecorded edit was made from goes; and if rules do not follow a folder that is moved.
    seed: 629,
    only: ['holdingAndMove', 'whileReading', 'damagedReleased', 'whileReading', 'release', 'holdOnly'],
    chosenFor: ['audio let go of', 'changed while the archive reads', 'released audio damaged on the archive',
        'named as not confirmed', 'edited while it was to leave'],
})
