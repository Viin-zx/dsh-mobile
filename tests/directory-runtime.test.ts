import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDirectoryConfig, type ResolvedDirectoryConfig } from '../src/directory/config.js'
import type { MachineIdentitySeams } from '../src/directory/device-identity.js'
import type { HostAccountSnapshot, HostCredentialRecord, HostCredentials } from '../src/directory/host-seams.js'
import { startDirectoryRuntime } from '../src/directory/runtime.js'
import { parseDirectoryState } from '../src/directory/store.js'
import { createTestTlsChain } from './tls-fixtures.js'

const FAKE_FRPC = fileURLToPath(new URL('./support/fake-frpc.mjs', import.meta.url))
const roots: string[] = []

// Rebuilt states must derive the same id without shelling out on the test host.
const MACHINE_IDENTITY: MachineIdentitySeams = {
  run: async () => '    MachineGuid    REG_SZ    11111111-1111-4111-8111-111111111111',
}

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-runtime-'))
  roots.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function directoryConfig(overrides: Parameters<typeof resolveDirectoryConfig>[0] = {}): ResolvedDirectoryConfig {
  const resolved = resolveDirectoryConfig({ enabled: true, heartbeatIntervalMs: 5_000, ...overrides })
  if (resolved === undefined) throw new Error('expected an enabled directory config')
  return resolved
}

interface WireRequest {
  readonly method: string
  readonly path: string
  readonly headers: IncomingMessage['headers']
  readonly body: Record<string, unknown>
}

async function wireServer(options: { now?: () => number, pairPublicKey?: string, relayTokenStatus?: number } = {}) {
  const requests: WireRequest[] = []
  const now = options.now ?? (() => 1_763_000_000_000)
  const relay = {
    subdomain: 'dev-test1234',
    publicUrl: 'https://dev-test1234.relay.mauwork.test',
    endpoint: 'relay.mauwork.test:7000',
    lease: 'header.payload.signature',
    leaseExpiresAt: 1_763_000_600_000,
  }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const parsed = body === '' ? {} : JSON.parse(body) as Record<string, unknown>
      requests.push({ method: request.method ?? '', path: request.url ?? '', headers: request.headers, body: parsed })
      response.setHeader('content-type', 'application/json')
      if (request.method === 'GET' && request.url === '/mio/client/v1/mobile/relay-endpoint-token') {
        const status = options.relayTokenStatus ?? 200
        response.statusCode = status
        if (status === 200) {
          response.end(JSON.stringify({ code: 200, msg: '', data: { token: 'endpoint-token' } }))
        } else {
          response.end(JSON.stringify({ code: status, msg: 'no route', data: null, errorCode: 'dev/not-found' }))
        }
        return
      }
      if (request.url === '/mio/client/v1/mobile/devices/register') {
        response.end(JSON.stringify({
          code: 200, msg: '', data: { deviceId: parsed.deviceId, serverTime: now(), relay },
        }))
        return
      }
      if (request.url === '/mio/client/v1/mobile/devices/heartbeat') {
        response.end(JSON.stringify({
          code: 200, msg: '', data: { known: true, serverTime: now() + 1_000, account: 'active', relay },
        }))
        return
      }
      if (request.url === '/mio/client/v1/mobile/pair-key' && options.pairPublicKey !== undefined) {
        response.end(JSON.stringify({
          code: 200, msg: '', data: { keys: [{ kid: 'k1', alg: 'EdDSA', publicKey: options.pairPublicKey }] },
        }))
        return
      }
      response.statusCode = 404
      response.end(JSON.stringify({ code: 404, msg: 'no route', data: null }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>(resolve => { server.close(() => { resolve() }) }),
  }
}

function accountStub() {
  const queue: HostAccountSnapshot[] = []
  let pending: ((result: IteratorResult<HostAccountSnapshot>) => void) | undefined
  const control = {
    signedIn: true,
    baseUrl: '',
    token: 'at-1',
    async getBusinessSession() {
      return control.signedIn ? { token: control.token } : null
    },
    getBusinessBaseUrl() {
      return control.baseUrl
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

function memoryCredentials() {
  const records = new Map<string, HostCredentialRecord>()
  const credentials: HostCredentials = {
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  }
  return { credentials, records }
}

function logger() {
  const messages: string[] = []
  return { messages, log: { info: (message: string) => { messages.push(message) }, warn: (message: string) => { messages.push(message) } } }
}

describe('directory runtime', () => {
  it('registers, then heartbeats when the account state changes', async () => {
    const home = await root()
    const wire = await wireServer()
    const account = accountStub()
    account.control.baseUrl = wire.baseUrl
    const { credentials, records } = memoryCredentials()
    const captured = logger()
    const chain = createTestTlsChain()
    const certFile = join(home, 'server.pem')
    await writeFile(certFile, chain.leafCert)
    const fingerprint = new X509Certificate(chain.leafCert).fingerprint256.replaceAll(':', '').toLowerCase()
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : name === 'credentials' ? credentials : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: captured.log,
          gateway: { lanPort: () => undefined, certFile: () => certFile },
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready

      expect(wire.requests).toHaveLength(1)
      expect(wire.requests[0]?.body).toMatchObject({
        deviceId: expect.stringMatching(/^[0-9a-f]{32}$/u),
        platform: 'win32',
        origins: [],
        tlsFingerprint: fingerprint,
      })
      expect(runtime.status()).toMatchObject({ phase: 'relay-connecting', subdomain: 'dev-test1234', relayConnected: false })

      const stored = parseDirectoryState(JSON.parse(await readFile(join(home, 'mobile-access', 'directory.json'), 'utf8')) as unknown)
      const key = records.get('dsh-mobile/relay-key')
      const payload = key?.payload as { publicKey?: unknown } | undefined
      expect(stored?.relay.subdomain).toBe('dev-test1234')
      expect(stored?.relayPublicKey).toBe(payload?.publicKey)

      account.deliver({ status: 'signed-in' })
      await vi.waitFor(() => { expect(runtime.status().lastHeartbeatAt).not.toBeNull() })
      expect(wire.requests.at(-1)?.body).toMatchObject({
        deviceId: stored?.deviceId,
        origins: [{ url: 'https://dev-test1234.relay.mauwork.test', kind: 'public', stable: true }],
        tlsFingerprint: fingerprint,
      })

      await runtime.stop()
    } finally {
      await wire.close()
    }
  })

  it('fetches the relay endpoint token once and writes it into the frpc configuration', async () => {
    const home = await root()
    const wire = await wireServer()
    const account = accountStub()
    account.control.baseUrl = wire.baseUrl
    const captured = logger()
    const frpcDirectory = join(home, 'frpc')
    await mkdir(frpcDirectory, { recursive: true })
    const metaPath = join(frpcDirectory, 'meta.json')
    await writeFile(metaPath, JSON.stringify({ log: join(frpcDirectory, 'runs.jsonl'), status: 'running' }))
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : name === 'credentials' ? memoryCredentials().credentials : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: captured.log,
          relay: {
            frpcBinary: process.execPath,
            command: [process.execPath, FAKE_FRPC, metaPath],
            localTarget: () => ({ host: '127.0.0.1', port: 3443 }),
          },
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready

      const tokenRequests = (): WireRequest[] =>
        wire.requests.filter(entry => entry.path === '/mio/client/v1/mobile/relay-endpoint-token')
      await vi.waitFor(() => { expect(tokenRequests()).toHaveLength(1) })
      expect(tokenRequests()[0]).toMatchObject({ method: 'GET', headers: { authorization: 'Bearer at-1' } })
      await vi.waitFor(async () => {
        expect(await readFile(join(home, 'mobile-access', 'relay', 'frpc.toml'), 'utf8')).toContain('token = "endpoint-token"')
      })

      // The next heartbeat renews the same lease; the token is reused instead
      // of asking the backend again for every registration tick.
      account.deliver({ status: 'signed-in' })
      await vi.waitFor(() => { expect(runtime.status().lastHeartbeatAt).not.toBeNull() })
      expect(tokenRequests()).toHaveLength(1)

      await runtime.stop()
    } finally {
      await wire.close()
    }
  }, 45_000)

  it('keeps token authentication off when the backend has no relay endpoint token', async () => {
    const home = await root()
    const wire = await wireServer({ relayTokenStatus: 404 })
    const account = accountStub()
    account.control.baseUrl = wire.baseUrl
    const captured = logger()
    const frpcDirectory = join(home, 'frpc')
    await mkdir(frpcDirectory, { recursive: true })
    const metaPath = join(frpcDirectory, 'meta.json')
    await writeFile(metaPath, JSON.stringify({ log: join(frpcDirectory, 'runs.jsonl'), status: 'running' }))
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : name === 'credentials' ? memoryCredentials().credentials : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: captured.log,
          relay: {
            frpcBinary: process.execPath,
            command: [process.execPath, FAKE_FRPC, metaPath],
            localTarget: () => ({ host: '127.0.0.1', port: 3443 }),
          },
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready

      const tokenRequests = (): WireRequest[] =>
        wire.requests.filter(entry => entry.path === '/mio/client/v1/mobile/relay-endpoint-token')
      await vi.waitFor(async () => {
        expect(await readFile(join(home, 'mobile-access', 'relay', 'frpc.toml'), 'utf8')).not.toContain('[auth]')
      })
      expect(tokenRequests()).toHaveLength(1)

      // The absent answer is cached for this session: heartbeats do not retry it.
      account.deliver({ status: 'signed-in' })
      await vi.waitFor(() => { expect(runtime.status().lastHeartbeatAt).not.toBeNull() })
      expect(tokenRequests()).toHaveLength(1)

      await runtime.stop()
    } finally {
      await wire.close()
    }
  }, 45_000)

  it('refetches the relay endpoint token after the account session changes', async () => {
    const home = await root()
    const wire = await wireServer()
    const account = accountStub()
    account.control.baseUrl = wire.baseUrl
    const captured = logger()
    const frpcDirectory = join(home, 'frpc')
    await mkdir(frpcDirectory, { recursive: true })
    const metaPath = join(frpcDirectory, 'meta.json')
    await writeFile(metaPath, JSON.stringify({ log: join(frpcDirectory, 'runs.jsonl'), status: 'running' }))
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : name === 'credentials' ? memoryCredentials().credentials : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: captured.log,
          relay: {
            frpcBinary: process.execPath,
            command: [process.execPath, FAKE_FRPC, metaPath],
            localTarget: () => ({ host: '127.0.0.1', port: 3443 }),
          },
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready

      const tokenRequests = (): WireRequest[] =>
        wire.requests.filter(entry => entry.path === '/mio/client/v1/mobile/relay-endpoint-token')
      await vi.waitFor(() => { expect(tokenRequests()).toHaveLength(1) })
      expect(tokenRequests()[0]?.headers.authorization).toBe('Bearer at-1')

      account.control.token = 'at-2'
      account.deliver({ status: 'signed-in' })
      await vi.waitFor(() => { expect(tokenRequests()).toHaveLength(2) })
      expect(tokenRequests()[1]?.headers.authorization).toBe('Bearer at-2')

      await runtime.stop()
    } finally {
      await wire.close()
    }
  }, 45_000)

  it('waits for sign-in and starts registering after the watch fires', async () => {
    const home = await root()
    const wire = await wireServer()
    const account = accountStub()
    account.control.signedIn = false
    account.control.baseUrl = wire.baseUrl
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: logger().log,
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready
      expect(runtime.status().phase).toBe('waiting-account')
      expect(wire.requests).toHaveLength(0)

      account.control.signedIn = true
      account.deliver({ status: 'signed-in' })
      await vi.waitFor(() => { expect(runtime.status().phase).toBe('relay-connecting') })
      expect(wire.requests[0]?.path).toBe('/mio/client/v1/mobile/devices/register')

      await runtime.stop()
    } finally {
      await wire.close()
    }
  })

  it('stays idle without the account service', async () => {
    const home = await root()
    const captured = logger()
    const runtime = await startDirectoryRuntime(
      { get: () => undefined },
      {
        stateFile: join(home, 'mobile-access', 'state.json'),
        config: directoryConfig(),
        clientVersion: '0.8.16',
        platform: 'win32',
        machineIdentity: MACHINE_IDENTITY,
        logger: captured.log,
      },
    )
    expect(runtime).toBeUndefined()
    expect(captured.messages.join('\n')).toContain('account service is unavailable')
  })

  it('stays idle when the backend address is unusable', async () => {
    const home = await root()
    const account = accountStub()
    account.control.baseUrl = 'not a url'
    const captured = logger()
    const runtime = await startDirectoryRuntime(
      { get: name => name === 'mioAccount' ? account.control : undefined },
      {
        stateFile: join(home, 'mobile-access', 'state.json'),
        config: directoryConfig(),
        clientVersion: '0.8.16',
        platform: 'win32',
        machineIdentity: MACHINE_IDENTITY,
        logger: captured.log,
      },
    )
    expect(runtime).toBeUndefined()
    expect(captured.messages.join('\n')).toContain('account directory is disabled')
  })

  it('registers with a process-local key when the credential seam is absent', async () => {
    const home = await root()
    const wire = await wireServer()
    const account = accountStub()
    account.control.baseUrl = wire.baseUrl
    const captured = logger()
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: captured.log,
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready
      expect(wire.requests[0]?.body.relayPublicKey).toMatch(/^[A-Za-z0-9_-]+$/u)
      expect(captured.messages.join('\n')).toContain('relay key is process-local')
      await runtime.stop()
    } finally {
      await wire.close()
    }
  })

  it('stops the watch subscription and timers', async () => {
    const home = await root()
    const wire = await wireServer()
    const account = accountStub()
    account.control.baseUrl = wire.baseUrl
    try {
      const runtime = await startDirectoryRuntime(
        { get: name => name === 'mioAccount' ? account.control : undefined },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: logger().log,
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready
      await runtime.stop()
      const seen = wire.requests.length

      account.deliver({ status: 'signed-in' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(wire.requests).toHaveLength(seen)
    } finally {
      await wire.close()
    }
  })

  it('accepts a valid ticket when the local clock runs two minutes ahead', async () => {
    const home = await root()
    const backend = generateKeyPairSync('ed25519')
    const phone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const backendNow = () => Date.now() - 120_000
    const pairPublicKey = (backend.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url')
    const phoneKey = (phone.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url')
    const wire = await wireServer({ now: backendNow, pairPublicKey })
    const origin = 'https://192.168.1.20:3445'
    try {
      const runtime = await startDirectoryRuntime(
        {
          get: name => name === 'mioAccount'
            ? {
                async getBusinessSession() { return { token: 'at-1', userId: '1001' } },
                getBusinessBaseUrl() { return wire.baseUrl },
                watch(signal: AbortSignal): AsyncIterable<HostAccountSnapshot> {
                  return {
                    [Symbol.asyncIterator]: () => ({
                      next(): Promise<IteratorResult<HostAccountSnapshot>> {
                        return new Promise(resolve => {
                          signal.addEventListener('abort', () => {
                            resolve({ done: true, value: undefined })
                          }, { once: true })
                        })
                      },
                    }),
                  }
                },
              }
            : undefined,
        },
        {
          stateFile: join(home, 'mobile-access', 'state.json'),
          config: directoryConfig(),
          clientVersion: '0.8.16',
          platform: 'win32',
          machineIdentity: MACHINE_IDENTITY,
          logger: logger().log,
          gateway: {
            lanPort: () => undefined,
            certFile: () => undefined,
            issueDevice: async () => ({ token: 'device-token', deviceId: 'a'.repeat(32) }),
          },
        },
      )
      if (runtime === undefined) throw new Error('expected a runtime')
      await runtime.ready
      const deviceId = runtime.status().deviceId
      if (deviceId === '') throw new Error('expected a registered device')

      const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
      const issuedAt = Math.floor(backendNow() / 1_000)
      const header = encode({ alg: 'EdDSA', kid: 'k1', typ: 'JWT' })
      const payload = encode({
        v: 1, tid: 'ticket-skew', uid: '1001', hid: deviceId, pid: 'phone-1', pk: phoneKey,
        iat: issuedAt, exp: issuedAt + 120,
      })
      const signingInput = Buffer.from(`${header}.${payload}`, 'ascii')
      const ticket = `${header}.${payload}.${sign(null, signingInput, backend.privateKey).toString('base64url')}`
      const timestamp = backendNow()
      const digest = createHash('sha256').update(ticket, 'utf8').digest('hex')
      const signature = sign('sha256', Buffer.from(`${digest}|phone-1|${String(timestamp)}`, 'utf8'), phone.privateKey)
        .toString('base64url')
      const pairing = runtime.pairing()
      if (pairing === undefined) throw new Error('expected pairing endpoints')

      const decision = await pairing.redeem({
        ticket, phoneDeviceId: 'phone-1', phoneName: 'Pixel 9', phonePublicKey: phoneKey, timestamp, signature,
      }, origin)

      expect(decision).toMatchObject({
        kind: 'granted',
        credential: { token: 'device-token', origin, host: '192.168.1.20:3445' },
      })
      await runtime.stop()
    } finally {
      await wire.close()
    }
  })
})
