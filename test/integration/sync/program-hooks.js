/**
 * Loaded into the compiled program before it starts (`node --require`), to kill it for real at one of its steps, or to have it
 * run on a later day. LAB_HOOKS names a file with what to do, which is read when the program starts; there need not be one.
 *
 *   killAt      the step at which the process kills itself, counted over all programs that use the same `count`
 *   count       a file that gets one byte for each step
 *   within      only steps on files that have this in their path are counted, so not the start of other programs
 *   afterwards  whether that step is still done; a program that it starts goes on by itself then
 *   aheadMs     how far ahead the clock is
 *   asked       a file that gets all that archives are asked to confirm
 *
 * A step is anything that alters files, or the start of another program.
 */
const childProcess = require('node:child_process')
const fs = require('node:fs')
const promises = require('node:fs/promises')

const {killAt = null, count = null, within = null, afterwards = false, aheadMs = 0, asked = null} = fs.existsSync(process.env.LAB_HOOKS)
    ? JSON.parse(fs.readFileSync(process.env.LAB_HOOKS, 'utf8')) : {}

if (aheadMs !== 0) {
    const Actual = Date
    globalThis.Date = new Proxy(Actual, {
        construct: (target, args) => args.length > 0 ? new target(...args) : new target(target.now() + aheadMs),
        get: (target, name) => name === 'now' ? () => target.now() + aheadMs : Reflect.get(target, name),
    })
}

const die = () => process.kill(process.pid, 'SIGKILL')

function isLast(files) {
    if (killAt === null || (within !== null && !files.some(file => String(file).includes(within)))) {
        return false
    }
    fs.appendFileSync(count, 'x')
    return fs.statSync(count).size === killAt
}

const {open, ...others} = promises
for (const name of ['rename', 'link', 'unlink', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'chmod', 'copyFile', 'utimes', 'writeFile']) {
    const actual = others[name]
    promises[name] = async (...args) => {
        const isEnd = isLast(args)
        if (isEnd && !afterwards) {
            die()
        }
        const result = await actual(...args)
        if (isEnd) {
            die()
        }
        return result
    }
}

promises.open = async (...args) => {
    if (args[1] !== undefined && args[1] !== 'r' && isLast(args)) {
        if (afterwards) {
            await open(...args)
        }
        die()
    }
    const handle = await open(...args)
    // Waiting for the disk takes most of the time, and shows nothing where no power is cut.
    handle.sync = async () => undefined
    return handle
}

const {spawn} = childProcess
childProcess.spawn = (...args) => {
    const isEnd = isLast([])
    if (isEnd && !afterwards) {
        die()
    }
    const child = spawn(...args)
    if (asked !== null && args[1].some(word => word.includes(" 'peer' 'confirm' "))) {
        const {write} = child.stdin
        child.stdin.write = (chunk, ...rest) => {
            fs.appendFileSync(asked, chunk)
            return write.call(child.stdin, chunk, ...rest)
        }
    }
    if (isEnd) {
        // It gets to its work, or most of the way.
        setTimeout(die, 20)
    }
    return child
}
