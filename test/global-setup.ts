/** Makes a folder for what the workers of one test run share. It is there before any of them starts. */
import {mkdtempSync, realpathSync} from "node:fs"
import os from "node:os"
import path from "node:path"

export default function setUp(): void {
    process.env.SAMPLE_LIBRARY_TEST_RUN = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'test-run-')))
}
