import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DirectoryStore, directoryStatePath, parseDirectoryState, resolveDshHome } from '../src/directory/store.js'

const roots: string[] = []

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-directory-'))
  roots.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('directory state store', () => {
  it('creates a fresh file on first load and keeps the device id across restarts', async () => {
    const home = await root()
    let generated = 0
    const first = new DirectoryStore(directoryStatePath(home), {
      now: () => 1_700_000_000_000,
      deviceName: () => '张三的 MacBook',
      createDeviceId: () => `device-${++generated}`,
    })
    const state = await first.load()
    expect(state).toEqual({
      version: 2,
      deviceId: 'device-1',
      deviceName: '张三的 MacBook',
      relay: { subdomain: '', publicUrl: '', endpoint: '' },
      relayPublicKey: '',
      lastRegisteredAt: 1_700_000_000_000,
      removedFromAccount: false,
    })
    const raw = JSON.parse(await readFile(directoryStatePath(home), 'utf8')) as unknown
    expect(parseDirectoryState(raw)).toEqual(state)

    const second = new DirectoryStore(directoryStatePath(home), {
      now: () => 1_700_000_001_000,
      deviceName: () => '另一个名字',
      createDeviceId: () => 'device-2',
    })
    expect(await second.load()).toEqual(state)
    expect(generated).toBe(1)
  })

  it('awaits the id factory and reuses its id after the file is removed', async () => {
    const home = await root()
    const options = { now: () => 1, deviceName: () => 'desk', createDeviceId: async () => 'machine-id' }
    expect((await new DirectoryStore(directoryStatePath(home), options).load()).deviceId).toBe('machine-id')
    await rm(directoryStatePath(home))
    const rebuilt = await new DirectoryStore(directoryStatePath(home), options).load()
    expect(rebuilt.deviceId).toBe('machine-id')
  })

  it('writes atomically without leaving temp files', async () => {    const home = await root()
    const store = new DirectoryStore(directoryStatePath(home), { now: () => 1, deviceName: () => 'desk', createDeviceId: () => 'id' })
    const state = await store.load()
    await store.save({
      ...state,
      relay: { subdomain: 'abc', publicUrl: 'https://abc.relay.example', endpoint: 'relay.example:7000' },
      relayPublicKey: 'spki',
      lastRegisteredAt: 2,
    })
    const reloaded = await store.load()
    expect(reloaded.relay.subdomain).toBe('abc')
    expect(reloaded.relayPublicKey).toBe('spki')
    expect(reloaded.lastRegisteredAt).toBe(2)
    const files = await readdir(join(home, 'mobile-access'))
    expect(files).toEqual(['directory.json'])
  })

  it('backs up a corrupt file and rebuilds instead of throwing', async () => {
    const home = await root()
    const file = directoryStatePath(home)
    await mkdir(join(home, 'mobile-access'), { recursive: true })
    await writeFile(file, '{ not json', 'utf8')
    const store = new DirectoryStore(file, { now: () => 424_242, deviceName: () => 'desk', createDeviceId: () => 'rebuilt' })
    const state = await store.load()
    expect(state.deviceId).toBe('rebuilt')
    const files = await readdir(join(home, 'mobile-access'))
    expect(files).toContain('directory.json.corrupt-424242')
    expect(await readFile(`${file}.corrupt-424242`, 'utf8')).toBe('{ not json')
    expect(parseDirectoryState(JSON.parse(await readFile(file, 'utf8')) as unknown)).toEqual(state)
  })

  it('treats an unknown schema shape as corrupt', async () => {
    const home = await root()
    const file = directoryStatePath(home)
    await mkdir(join(home, 'mobile-access'), { recursive: true })
    await writeFile(file, JSON.stringify({ version: 2, deviceId: 'x', deviceName: 'd', relay: {}, lastRegisteredAt: 0, removedFromAccount: false, extra: true }), 'utf8')
    const store = new DirectoryStore(file, { now: () => 7, deviceName: () => 'desk', createDeviceId: () => 'fresh' })
    expect((await store.load()).deviceId).toBe('fresh')
    expect(await readdir(join(home, 'mobile-access'))).toContain('directory.json.corrupt-7')
  })

  it('resolves the DSH home from the environment', () => {
    const configured = join(tmpdir(), 'dsh-home')
    expect(resolveDshHome({ DSH_HOME: ` ${configured} ` })).toBe(configured)
    expect(resolveDshHome({})).toMatch(/[\\/]\.dsh$/)
  })
})
