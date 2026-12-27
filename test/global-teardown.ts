import {rmSync} from "node:fs"

export default function tearDown(): void {
    const dir = process.env.SAMPLE_LIBRARY_TEST_RUN
    if (dir) {
        rmSync(dir, {recursive: true, force: true})
    }
}
