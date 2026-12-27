import {execFile, spawn} from "node:child_process"
import path from "node:path"
import {promisify} from "node:util"
import {CliLab, createCliLab} from "./cli-lab"

const root = path.resolve(__dirname, '../../..')
const main = path.join(root, 'dist', 'cli', 'main.js')
const exec = promisify(execFile)

let lab: CliLab
beforeAll(async () => {
    await exec('npm', ['run', 'build'], {cwd: root})
}, 180000)
beforeEach(() => {
    lab = createCliLab()
})
afterEach(() => lab.cleanUp())

const env = (): NodeJS.ProcessEnv => ({...process.env, ...lab.env})

async function built(...argv: string[]): Promise<string> {
    return (await exec(process.execPath, [main, ...argv], {env: env(), cwd: lab.root})).stdout
}

test('the built command shows its help', async () => {
    expect(await built('--help')).toContain('sample-library init <folder>')
})

test('the built command makes, lists and moves a library', async () => {
    lab.write('Samples/Drums/kick.wav', 'kick')
    await built('init', 'Samples', '--accept-double-space')
    expect(await built('ls')).toBe('Drums/kick.wav\n')
    await built('mv', 'Drums', 'Kits')
    expect(lab.snapshot()).toEqual({'Kits/kick.wav': 'kick'})
    await expect(built('nope')).rejects.toMatchObject({code: 2})
})

test('a closed output pipe ends the built command quietly', async () => {
    // Far more than a pipe holds, so that writing goes on after the reader has gone.
    for (let i = 0; i < 1500; i++) {
        lab.write(`Samples/${'a long folder name '.repeat(5)}/${i}.wav`, `${i % 7}`)
    }
    await built('init', 'Samples', '--accept-double-space')
    const child = spawn(process.execPath, [main, 'ls'], {env: env(), stdio: ['ignore', 'pipe', 'pipe']})
    let stderr = ''
    child.stderr.on('data', data => stderr += String(data))
    child.stdout.once('data', () => child.stdout.destroy())
    const code = await new Promise(resolve => child.on('close', resolve))
    expect({code, stderr}).toEqual({code: 0, stderr: ''})
})
