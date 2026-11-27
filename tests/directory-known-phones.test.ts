import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KnownPhoneStore, type KnownPhone } from '../src/directory/known-phones.js'

const roots: string[] = []

async function phoneFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-phones-'))
  roots.push(directory)
  return join(directory, 'directory-phones.json')
}

function binding(overrides: Partial<KnownPhone> = {}): KnownPhone {
  return {
    phoneDeviceId: 'phone-1',
    phonePublicKey: 'A'.repeat(124),
    gatewayDeviceId: 'd'.repeat(32),
    approvedAt: 1_000,
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('known phone store', () => {
  it('remembers a phone identity and finds it after a restart', async () => {
    const file = await phoneFile()
    await new KnownPhoneStore(file).remember(binding())
    expect(await new KnownPhoneStore(file).find('phone-1', 'A'.repeat(124))).toEqual(binding())
  })

  it('does not match a different id or key', async () => {
    const store = new KnownPhoneStore(await phoneFile())
    await store.remember(binding())
    expect(await store.find('phone-2', 'A'.repeat(124))).toBeUndefined()
    expect(await store.find('phone-1', 'B'.repeat(124))).toBeUndefined()
  })

  it('refreshes the bound device instead of duplicating the identity', async () => {
    const file = await phoneFile()
    const store = new KnownPhoneStore(file)
    await store.remember(binding())
    await store.remember(binding({ gatewayDeviceId: 'e'.repeat(32), approvedAt: 2_000 }))
    expect(await store.find('phone-1', 'A'.repeat(124))).toMatchObject({
      gatewayDeviceId: 'e'.repeat(32), approvedAt: 2_000,
    })
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { phones: KnownPhone[] }
    expect(parsed.phones).toHaveLength(1)
  })

  it('forgets one identity only', async () => {
    const store = new KnownPhoneStore(await phoneFile())
    await store.remember(binding())
    await store.remember(binding({ phoneDeviceId: 'phone-2' }))
    await store.forget('phone-1', 'A'.repeat(124))
    expect(await store.find('phone-1', 'A'.repeat(124))).toBeUndefined()
    expect(await store.find('phone-2', 'A'.repeat(124))).toBeDefined()
  })

  it('keeps the newest identities within the bound', async () => {
    const file = await phoneFile()
    const store = new KnownPhoneStore(file)
    for (let index = 0; index < 300; index += 1) {
      await store.remember(binding({ phoneDeviceId: `phone-${index}`, approvedAt: index }))
    }
    expect(await store.find('phone-0', 'A'.repeat(124))).toBeUndefined()
    expect(await store.find('phone-299', 'A'.repeat(124))).toBeDefined()
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { phones: KnownPhone[] }
    expect(parsed.phones).toHaveLength(256)
  })

  it('treats a corrupt file as empty so the phone is asked again', async () => {
    const file = await phoneFile()
    await writeFile(file, '{"version":1,"phones":[{"phoneDeviceId":1}]}', 'utf8')
    const store = new KnownPhoneStore(file)
    expect(await store.find('phone-1', 'A'.repeat(124))).toBeUndefined()
    await store.remember(binding())
    expect(await store.find('phone-1', 'A'.repeat(124))).toBeDefined()
  })

  it('rejects malformed bindings', async () => {
    const store = new KnownPhoneStore(await phoneFile())
    await expect(store.remember(binding({ gatewayDeviceId: 'short' }))).rejects.toThrow(TypeError)
    await expect(store.remember(binding({ phonePublicKey: 'not a key!' }))).rejects.toThrow(TypeError)
  })
})
