import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDirectoryConfig } from '../src/directory/config.js'
import type { HostAccountSnapshot, HostCredentialRecord, HostCredentials } from '../src/directory/host-seams.js'
import { startDirectoryRuntime } from '../src/directory/runtime.js'
import { parseDirectoryState } from '../src/directory/store.js'
import { createTestTlsChain } from './tls-fixtures.js'

const FAKE_FRPC = fileURLToPath(new URL('./support/fake-frpc.mjs', import.meta.url))

interface FakeBackend {
  readonly port: number
  start(): Promise<number>
  close(): Promise<void>
}

interface FakeBackendModule {
  createFakeBackend(options: { port?: number, stateFile?: string, delayMs?: number }): FakeBackend
}

// The fake backend is a sibling working tree; a standalone checkout of this
// package skips the integration case instead of failing on a missing file.
const fakeBackendFile = fileURLToPath(new URL('../../fake-backend/server.mjs', import.meta.url))
const fakeBackend: FakeBackendModule | undefined = existsSync(fakeBackendFile)
  ? await import(pathToFileURL(fakeBackendFile).href)
  : undefined

const roots: string[] = []

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-directory-e2e-'))
  roots.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function login(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/mio/client/v1/auth/login/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mobile: '13800000001', smsCode: '123456' }),
  })
  const payload = await response.json() as { data?: { accessToken?: unknown } }
  const token = payload.data?.accessToken
  if (typeof token !== 'string') throw new Error(`fake backend login failed (HTTP ${response.status})`)
  return token
}

function account(token: string, baseUrl: string) {
  return {
    async getBusinessSession() { return { token } },
    getBusinessBaseUrl() { return baseUrl },
    watch(signal: AbortSignal): AsyncIterable<HostAccountSnapshot> {
      return {
        [Symbol.asyncIterator]: () => ({
          next(): Promise<IteratorResult<HostAccountSnapshot>> {
            if (signal.aborted) return Promise.resolve({ done: true, value: undefined })
            return new Promise(resolve => {
              signal.addEventListener('abort', () => { resolve({ done: true, value: undefined }) }, { once: true })
            })
          },
          return(): Promise<IteratorResult<HostAccountSnapshot>> {
            return Promise.resolve({ done: true, value: undefined })
          },
        }),
      }
    },
  }
}

function memoryCredentials() {
  const records = new Map<string, HostCredentialRecord>()
  const credentials: HostCredentials = {
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  }
  return credentials
}

async function currentUserId(baseUrl: string, token: string): Promise<string> {
  const response = await fetch(`${baseUrl}/mio/client/v1/users/me`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const payload = await response.json() as { data?: { userId?: unknown } }
  const userId = payload.data?.userId
  if (typeof userId !== 'string') throw new Error(`fake backend /users/me failed (HTTP ${response.status})`)
  return userId
}

function controllableAccount(token: string, userId: string, baseUrl: string) {
  const queue: HostAccountSnapshot[] = []
  let pending: ((result: IteratorResult<HostAccountSnapshot>) => void) | undefined
  const control = {
    signedIn: false,
    async getBusinessSession() {
      return control.signedIn ? { token, userId } : null
    },
    getBusinessBaseUrl() {
      return baseUrl
    },
    watch(signal: AbortSignal): AsyncIterable<HostAccountSnapshot> {
      return {
        [Symbol.asyncIterator]: () => ({
          next(): Promise<IteratorResult<HostAccountSnapshot>> {
            const next = queue.shift()
            if (next !== undefined) return Promise.resolve({ done: false, value: next })
            if (signal.aborted) return Promise.resolve({ done: true, value: undefined })
            return new Promise(resolve => {
              pending = resolve
              signal.addEventListener('abort', () => {
                pending = undefined
                resolve({ done: true, value: undefined })
              }, { once: true })
            })
          },
          return(): Promise<IteratorResult<HostAccountSnapshot>> {
            return Promise.resolve({ done: true, value: undefined })
          },
        }),
      }
    },
  }
  return {
    control,
    deliver(snapshot: HostAccountSnapshot) {
      const resolve = pending
      pending = undefined
      if (resolve !== undefined) resolve({ done: false, value: snapshot })
      else queue.push(snapshot)
    },
  }
}

async function frpcRuns(log: string): Promise<readonly string[]> {
  if (!existsSync(log)) return []
  return (await readFile(log, 'utf8')).split('\n').filter(line => line !== '')
}

describe.skipIf(fakeBackend === undefined)('directory against the fake backend', () => {
  it('registers, heartbeats, and stops after the account removes the device', async () => {
    const home = await root()
    const backend = fakeBackend?.createFakeBackend({ port: 0, stateFile: join(home, 'backend-state.json') })
    if (backend === undefined) throw new Error('fake backend unavailable')
    const port = await backend.start()
    const baseUrl = `http://127.0.0.1:${port}`
    const token = await login(baseUrl)
    const config = resolveDirectoryConfig({ enabled: true, heartbeatIntervalMs: 5_000 })
    if (config === undefined) throw new Error('expected an enabled config')
    const messages: string[] = []
    const runtime = await startDirectoryRuntime(
      {
        get: name => name === 'mioAccount' ? account(token, baseUrl) : name === 'credentials' ? memoryCredentials() : undefined,
      },
      {
        stateFile: join(home, 'mobile-access', 'state.json'),
        config,
        clientVersion: '0.8.16',
        platform: 'win32',
        logger: { info: message => { messages.push(message) }, warn: message => { messages.push(message) } },
      },
    )
    if (runtime === undefined) throw new Error('expected a runtime')
    try {
      await runtime.ready
      const registered = runtime.status()
      expect(registered.phase).toBe('relay-connecting')
      expect(registered.subdomain).toMatch(/^dev-/u)

      const devicesResponse = await fetch(`${baseUrl}/mio/client/v1/mobile/devices`, {
        headers: { authorization: `Bearer ${token}` },
      })
      const devices = await devicesResponse.json() as {
        data: { devices: Array<{ deviceId: string, online: boolean, relay: { subdomain: string } }> }
      }
      const listed = devices.data.devices.find(device => device.deviceId === registered.deviceId)
      expect(listed).toMatchObject({ online: true, relay: { subdomain: registered.subdomain } })

      await runtime.refresh()
      await vi.waitFor(() => { expect(runtime.status().lastHeartbeatAt).not.toBeNull() })
      const stored = parseDirectoryState(JSON.parse(await readFile(join(home, 'mobile-access', 'directory.json'), 'utf8')) as unknown)
      expect(stored?.relay.subdomain).toBe(registered.subdomain)
      expect(stored?.relayPublicKey).not.toBe('')

      const removed = await fetch(`${baseUrl}/mio/client/v1/mobile/devices/${encodeURIComponent(registered.deviceId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      })
      expect(removed.status).toBe(204)
      await runtime.refresh()
      await vi.waitFor(() => { expect(runtime.status().phase).toBe('removed') })
      const afterRemoval = parseDirectoryState(JSON.parse(await readFile(join(home, 'mobile-access', 'directory.json'), 'utf8')) as unknown)
      expect(afterRemoval?.removedFromAccount).toBe(true)
    } finally {
      await runtime.stop()
      await backend.close()
    }
  })

  it('walks waiting-account → registering → relay-connecting → online, pairs a phone, then leaves', { timeout: 90_000 }, async () => {
    const home = await root()
    const backend = fakeBackend?.createFakeBackend({
      port: 0,
      stateFile: join(home, 'backend-state.json'),
      delayMs: 300,
    })
    if (backend === undefined) throw new Error('fake backend unavailable')
    const port = await backend.start()
    const baseUrl = `http://127.0.0.1:${port}`
    const token = await login(baseUrl)
    const userId = await currentUserId(baseUrl, token)

    const frpcDirectory = join(home, 'frpc')
    await mkdir(frpcDirectory, { recursive: true })
    const frpcLog = join(frpcDirectory, 'runs.jsonl')
    const metaPath = join(frpcDirectory, 'meta.json')
    await writeFile(metaPath, JSON.stringify({ log: frpcLog, status: 'running' }))
    const chain = createTestTlsChain()
    const certFile = join(home, 'server.pem')
    await writeFile(certFile, chain.leafCert)

    const account = controllableAccount(token, userId, baseUrl)
    const acceptedOrigins: string[] = []
    const issued: string[] = []
    const messages: string[] = []
    const config = resolveDirectoryConfig({ enabled: true, heartbeatIntervalMs: 5_000, requireApproval: true })
    if (config === undefined) throw new Error('expected an enabled config')
    const runtime = await startDirectoryRuntime(
      {
        get: name => name === 'mioAccount'
          ? account.control
          : name === 'credentials' ? memoryCredentials() : undefined,
      },
      {
        stateFile: join(home, 'mobile-access', 'state.json'),
        config,
        clientVersion: '0.8.16',
        platform: 'win32',
        logger: { info: message => { messages.push(message) }, warn: message => { messages.push(message) } },
        gateway: {
          lanPort: () => 3443,
          certFile: () => certFile,
          issueDevice: async phoneName => {
            const issuedToken = `phone-token-${phoneName}`
            issued.push(issuedToken)
            return { token: issuedToken, deviceId: 'b'.repeat(32) }
          },
          deviceActive: () => true,
          acceptRelayOrigin: origin => { acceptedOrigins.push(origin) },
        },
        relay: {
          frpcBinary: process.execPath,
          command: [process.execPath, FAKE_FRPC, metaPath],
          localTarget: () => ({ host: '127.0.0.1', port: 3443 }),
        },
      },
    )
    if (runtime === undefined) throw new Error('expected a runtime')
    try {
      await runtime.ready
      const observed = [runtime.status().phase]
      expect(observed).toEqual(['waiting-account'])

      account.control.signedIn = true
      account.deliver({ status: 'signed-in' })
      await vi.waitFor(() => { expect(runtime.status().phase).toBe('registering') })
      observed.push('registering')
      await vi.waitFor(() => { expect(runtime.status().phase).toBe('relay-connecting') }, { timeout: 15_000 })
      observed.push('relay-connecting')
      await vi.waitFor(() => { expect(runtime.status().phase).toBe('online') }, { timeout: 30_000 })
      observed.push('online')
      expect(observed).toEqual(['waiting-account', 'registering', 'relay-connecting', 'online'])

      const online = runtime.status()
      expect(online.relayConnected).toBe(true)
      expect(online.subdomain).toMatch(/^dev-/u)
      expect(online.publicUrl).toBe(`https://${online.subdomain}.relay.mauwork.test`)
      expect(acceptedOrigins).toContain(online.publicUrl)

      const frpcConfig = await readFile(join(home, 'mobile-access', 'relay', 'frpc.toml'), 'utf8')
      expect(frpcConfig).toContain('serverAddr = "relay.mauwork.test"')
      expect(frpcConfig).toContain('serverPort = 7000')
      expect(frpcConfig).toContain(`user = "${online.deviceId}"`)
      expect(frpcConfig).toContain(`customDomains = ["${online.subdomain}.relay.mauwork.test"]`)
      expect(frpcConfig).toContain('metadatas = { lease = "')

      await runtime.refresh()
      await vi.waitFor(async () => {
        const events = (await frpcRuns(frpcLog)).map(line => (JSON.parse(line) as { event: string }).event)
        expect(events).toContain('reload')
      }, { timeout: 15_000 })
      expect(runtime.status().lastHeartbeatAt).not.toBeNull()

      const phoneDeviceId = 'phone-test-1'
      const phoneName = '测试手机'
      const phone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      const phonePublicKey = phone.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
      const ticketResponse = await fetch(`${baseUrl}/mio/client/v1/mobile/pair-tickets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ hostDeviceId: online.deviceId, phoneDeviceId, phoneName, phonePublicKey }),
      })
      const ticketPayload = await ticketResponse.json() as { data?: { ticket?: unknown } }
      const ticket = ticketPayload.data?.ticket
      if (typeof ticket !== 'string') throw new Error(`fake backend pair ticket failed (HTTP ${ticketResponse.status})`)
      const timestamp = Date.now()
      const digest = createHash('sha256').update(ticket, 'utf8').digest('hex')
      const phoneSignature = sign(
        'sha256',
        Buffer.from(`${digest}|${phoneDeviceId}|${String(timestamp)}`, 'utf8'),
        phone.privateKey,
      ).toString('base64url')
      const origin = 'https://192.168.1.20:3443'
      const pairing = runtime.pairing()
      if (pairing === undefined) throw new Error('expected pairing endpoints')
      const redeemBody = { ticket, phoneDeviceId, phoneName, phonePublicKey, timestamp, signature: phoneSignature }
      const decision = await pairing.redeem(redeemBody, origin)
      expect(decision.kind).toBe('pending')
      if (decision.kind !== 'pending') throw new Error('expected a pending approval')
      expect(runtime.approvals()).toMatchObject([{ id: decision.approvalId, phoneDeviceId, phoneName }])
      expect(await runtime.decide(decision.approvalId, true)).toBe('approved')
      expect(pairing.approvalStatus(decision.approvalId)).toMatchObject({
        status: 'approved',
        credential: { token: `phone-token-${phoneName}`, origin, host: '192.168.1.20:3443' },
      })
      expect(issued).toEqual([`phone-token-${phoneName}`])
      expect(await pairing.redeem(redeemBody, origin)).toMatchObject({ kind: 'rejected', reason: 'replay' })

      // The same phone key now redeems a fresh ticket from another address.
      const retryTicketResponse = await fetch(`${baseUrl}/mio/client/v1/mobile/pair-tickets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ hostDeviceId: online.deviceId, phoneDeviceId, phoneName, phonePublicKey }),
      })
      const retryPayload = await retryTicketResponse.json() as { data?: { ticket?: unknown } }
      if (typeof retryPayload.data?.ticket !== 'string') throw new Error('fake backend retry ticket failed')
      const retryTicket = retryPayload.data.ticket
      const retryTimestamp = Date.now()
      const retryDigest = createHash('sha256').update(retryTicket, 'utf8').digest('hex')
      const retrySignature = sign(
        'sha256',
        Buffer.from(`${retryDigest}|${phoneDeviceId}|${String(retryTimestamp)}`, 'utf8'),
        phone.privateKey,
      ).toString('base64url')
      const retry = await pairing.redeem({
        ticket: retryTicket,
        phoneDeviceId,
        phoneName,
        phonePublicKey,
        timestamp: retryTimestamp,
        signature: retrySignature,
      }, 'https://192.168.1.21:3443')
      expect(retry).toMatchObject({
        kind: 'granted',
        credential: { token: `phone-token-${phoneName}`, origin: 'https://192.168.1.21:3443' },
      })
      expect(issued).toHaveLength(2)
      const knownPhones = JSON.parse(
        await readFile(join(home, 'mobile-access', 'directory-phones.json'), 'utf8'),
      ) as { phones: { phoneDeviceId: string; phonePublicKey: string }[] }
      expect(knownPhones.phones).toMatchObject([{ phoneDeviceId, phonePublicKey }])

      const webServer = frpcConfig.split('[webServer]')[1] ?? ''
      const adminPort = Number(/port = (\d+)/u.exec(webServer)?.[1])
      expect(Number.isSafeInteger(adminPort) && adminPort > 0).toBe(true)
      await runtime.leaveAccount()
      expect(runtime.status()).toMatchObject({ phase: 'removed', relayConnected: false })
      const devicesResponse = await fetch(`${baseUrl}/mio/client/v1/mobile/devices`, {
        headers: { authorization: `Bearer ${token}` },
      })
      const devicesPayload = await devicesResponse.json() as { data: { devices: unknown[] } }
      expect(devicesPayload.data.devices).toHaveLength(0)
      await vi.waitFor(async () => {
        await expect(fetch(`http://127.0.0.1:${String(adminPort)}/api/status`)).rejects.toThrow()
      }, { timeout: 10_000 })
    } finally {
      await runtime.stop()
      await backend.close()
    }
  })

  it('keeps one device record when directory.json is deleted and the runtime restarts', { timeout: 30_000 }, async () => {
    const home = await root()
    const backend = fakeBackend?.createFakeBackend({ port: 0, stateFile: join(home, 'backend-state.json') })
    if (backend === undefined) throw new Error('fake backend unavailable')
    const port = await backend.start()
    const baseUrl = `http://127.0.0.1:${port}`
    const token = await login(baseUrl)
    const config = resolveDirectoryConfig({ enabled: true, heartbeatIntervalMs: 5_000 })
    if (config === undefined) throw new Error('expected an enabled config')
    const credentials = memoryCredentials()
    const messages: string[] = []
    const log = {
      info: (message: string) => { messages.push(message) },
      warn: (message: string) => { messages.push(message) },
    }
    const accountService = account(token, baseUrl)
    const services = {
      get: (name: string) => name === 'mioAccount' ? accountService : name === 'credentials' ? credentials : undefined,
    }
    const options = {
      stateFile: join(home, 'mobile-access', 'state.json'),
      config,
      clientVersion: '0.8.27',
      platform: 'win32' as const,
      logger: log,
      machineIdentity: {
        run: async () => '    MachineGuid    REG_SZ    11111111-1111-4111-8111-111111111111',
      },
    }
    try {
      const first = await startDirectoryRuntime(services, options)
      if (first === undefined) throw new Error('expected a runtime')
      const registered = await (async () => {
        try {
          await first.ready
          return first.status()
        } finally {
          await first.stop()
        }
      })()
      expect(registered.deviceId).toMatch(/^[0-9a-f]{32}$/u)

      await rm(join(home, 'mobile-access', 'directory.json'))
      const second = await startDirectoryRuntime(services, options)
      if (second === undefined) throw new Error('expected a runtime')
      try {
        await second.ready
        expect(second.status()).toMatchObject({ deviceId: registered.deviceId, subdomain: registered.subdomain })

        const devicesResponse = await fetch(`${baseUrl}/mio/client/v1/mobile/devices`, {
          headers: { authorization: `Bearer ${token}` },
        })
        const devices = await devicesResponse.json() as { data: { devices: Array<{ deviceId: string }> } }
        expect(devices.data.devices.filter(device => device.deviceId === registered.deviceId)).toHaveLength(1)
        expect(devices.data.devices).toHaveLength(1)
      } finally {
        await second.stop()
      }
    } finally {
      await backend.close()
    }
  })
})
