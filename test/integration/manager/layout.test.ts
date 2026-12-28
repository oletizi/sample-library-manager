import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {configFile, layoutFor, loadConfig, saveConfig} from "@/manager/layout"

let root: string

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-'))
})

afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
})

test('keeps the data beside the folder', () => {
    const data = '/a/samples.library-data'
    expect(layoutFor('/a/samples')).toEqual({
        folder: '/a/samples',
        data,
        journal: `${data}/journal`,
        store: `${data}/store`,
        staging: `${data}/staging`,
        aside: `${data}/aside`,
        state: `${data}/folder-state`,
        recorded: `${data}/recorded-files`,
        lock: `${data}/lock`,
        machine: `${data}/machine.json`,
        peers: `${data}/peers.json`,
        archived: `${data}/archived`,
        incoming: `${data}/incoming`,
        damaged: `${data}/damaged-audio`,
        syncLock: `${data}/sync.lock`,
        joining: `${data}/joining.json`,
    })
})

test('ignores a trailing slash', () => {
    expect(layoutFor('/a/samples/')).toEqual(layoutFor('/a/samples'))
})

test.each(['samples', './samples', '', '/'])('refuses the folder %j', folder => {
    expect(() => layoutFor(folder)).toThrow(expect.objectContaining({code: 'BAD_PATH'}))
})

test('the config file is the one named, else the one under HOME', () => {
    expect(configFile({SAMPLE_LIBRARY_CONFIG: '/x/c.json', HOME: '/h'})).toBe('/x/c.json')
    expect(configFile({HOME: '/h'})).toBe('/h/.config/sample-library/config.json')
})

test('says what to set when there is no place for the config', () => {
    expect(() => configFile({})).toThrow(/SAMPLE_LIBRARY_CONFIG.*HOME/)
})

test('no config file is null', async () => {
    expect(await loadConfig(path.join(root, 'none', 'config.json'))).toBeNull()
})

test('saves the config, creating its folder, and replaces it', async () => {
    const file = path.join(root, 'a', 'b', 'config.json')
    await saveConfig(file, {version: 1, folder: '/samples'})
    await saveConfig(file, {version: 1, folder: '/other'})
    expect(await loadConfig(file)).toEqual({version: 1, folder: '/other'})
    expect(fs.readdirSync(path.dirname(file))).toEqual(['config.json'])
})

test.each([
    '', 'nonsense', 'null', '[]', '{"folder":"/s"}', '{"version":2,"folder":"/s"}',
    '{"version":1}', '{"version":1,"folder":"relative"}', '{"version":1,"folder":5}',
    '{"version":1,"folder":"/s","more":1}',
])('refuses the config %j', async text => {
    const file = path.join(root, 'config.json')
    fs.writeFileSync(file, text)
    await expect(loadConfig(file)).rejects.toMatchObject({
        code: 'BAD_RECORD', message: expect.stringContaining(file),
    })
})

test('does not save a config it could not load', async () => {
    const file = path.join(root, 'config.json')
    await expect(saveConfig(file, {version: 1, folder: 'relative'})).rejects.toMatchObject({code: 'BAD_PATH'})
    expect(fs.existsSync(file)).toBe(false)
})

test('leaves no temporary file when the config cannot be replaced', async () => {
    const file = path.join(root, 'config.json')
    fs.mkdirSync(path.join(file, 'in-the-way'), {recursive: true})
    await expect(saveConfig(file, {version: 1, folder: '/samples'})).rejects.toThrow()
    expect(fs.readdirSync(root)).toEqual(['config.json'])
})
