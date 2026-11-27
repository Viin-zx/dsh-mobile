import { describe, expect, it } from 'vitest'
import { AccessController, AccessError } from '../src/access.js'
import { MemoryDeviceStore } from '../src/storage.js'

function controller(now: () => number, maxDevices = 4): { access: AccessController, store: MemoryDeviceStore } {
  const store = new MemoryDeviceStore()
  return {
    store,
    access: new AccessController(store, {
      pairingTtlMs: 60_000,
      deviceTtlMs: 3_600_000,
      sessionTtlMs: 30_000,
      maxDevices,
      maxSessions: 4,
      rateLimitWindowMs: 60_000,
      maxPairingAttempts: 4,
      maxRateLimitKeys: 4,
      now,
    }),
  }
}

describe('directory device issuance', () => {
  it('writes a durable credential that authorizes like a QR pairing', async () => {
    const { access, store } = controller(() => 10_000)
    await access.initialize()

    const issued = await access.issueDevice('Pixel 9')
    expect(issueDeviceLabel(store)).toBe('Pixel 9')
    const durable = JSON.stringify(store.inspect())
    expect(durable).not.toContain(issued.deviceToken)
    expect(durable).not.toContain(issued.sessionToken)
    expect(store.inspect().devices[0]?.tokenDigest).toMatch(/^[a-f\d]{64}$/u)

    expect(access.authorizeDevice(issued.deviceToken)).toMatchObject({ deviceId: issued.deviceId })
    const authorization = access.authorizeSession(issued.sessionToken)
    expect(() => access.assertCsrf(authorization, issued.csrfToken)).not.toThrow()
    await access.close()
  })

  it('leaves an open QR pairing window untouched', async () => {
    const { access, store } = controller(() => 10_000)
    await access.initialize()

    const opened = await access.openPairing()
    await access.issueDevice('Pixel 9')
    const paired = await access.pair('192.168.1.3', opened.token, 'QR phone')

    expect(paired.deviceToken).not.toBe('')
    expect(store.inspect().devices).toHaveLength(2)
    await access.close()
  })

  it('enforces the device limit and label rules', async () => {
    const { access } = controller(() => 10_000, 1)
    await access.initialize()

    await expect(access.issueDevice('')).rejects.toThrowError(AccessError)
    await access.issueDevice('Pixel 9')
    await expect(access.issueDevice('Tablet')).rejects.toMatchObject({ status: 409, code: 'device_limit' })
    await access.close()
  })
})

function issueDeviceLabel(store: MemoryDeviceStore): string | undefined {
  return store.inspect().devices[0]?.label
}
