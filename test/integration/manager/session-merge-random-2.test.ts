/** Random sessions of three machines, part 2 of 3: see session-merge.ts and session-merge-seeds.ts. */
import {testSessions} from "./session-merge-seeds"

jest.mock('node:fs/promises', () =>
    jest.requireActual<typeof import('./kill-switch')>('./kill-switch').killableFilePromises())

testSessions(1)
