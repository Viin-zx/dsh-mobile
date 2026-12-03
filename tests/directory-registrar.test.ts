import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  DirectoryApi, DirectoryRelay, DirectorySession, HeartbeatRequest, HeartbeatResult,
  RegisterDeviceRequest, RegisterDeviceResult,
} from '../src/directory/directory-client.js'
import { DirectoryRequestError } from '../src/directory/directory-client.js'
import type { DirectoryScheduler } from '../src/directory/registrar.js'
import { DirectoryRegistrar } from '../src/directory/registrar.js'
import { DirectoryStore, directoryStatePath } from '../src/directory/store.js'

const NOW = 1_763_000_000_000
const roots: string[] = []

class ManualScheduler implements DirectoryScheduler {
  private queue: Array<{ callback: () => void, delayMs: number }> = []

  set(callback: () => void, delayMs: number): unknown {
    this.queue.push({ callback, delayMs })
    return callback
  }

  clear(handle: unknown): void {
    this.queue = this.queue.filter(entry => entry.callback !== handle)
  }

  delays(): number[] {
    return this.queue.map(entry => entry.delayMs)
  }

  async fire(): Promise<number> {
    const entry = this.queue.shift()
    if (entry === undefined) throw new Error('no scheduled timer')
    entry.callback()
    await Promise.resolve()
    return entry.delayMs
  }
}

interface StubCalls {
  readonly register: RegisterDeviceRequest[]
  readonly heartbeat: HeartbeatRequest[]
  readonly remove: string[]
}

function stubApi() {
  const calls: StubCalls = { register: [], heartbeat: [], remove: [] }
  const registerResults: Array<RegisterDeviceResult | Error> = []
  const heartbeatResults: Array<HeartbeatResult | Error> = []
  const api: DirectoryApi = {
    register: async (_session, request) => {
      calls.register.push(request)
      const next = registerResults.shift()
      if (next === undefined) throw new Error('unexpected register')
      if (next instanceof Error) throw next
      return next
    },
    heartbeat: async (_session, request) => {
      calls.heartbeat.push(request)
      const next = heartbeatResults.shift()
      if (next === undefined) throw new Error('unexpected heartbeat')
      if (next instanceof Error) throw next
      return next
    },
    remove: async (_session, deviceId) => { calls.remove.push(deviceId) },
  }
  return { api, calls, registerResults, heartbeatResults }
}

const RELAY: DirectoryRelay = {
  subdomain: 'dev-a1b2c3d4',
  publicUrl: 'https://dev-a1b2c3d4.relay.mauwork.test',
  endpoint: 'relay.mauwork.test:7000',
  lease: 'header.payload.signature',
  leaseExpiresAt: NOW + 600_000,
}

function registerResult(relay: DirectoryRelay = RELAY): RegisterDeviceResult {
  return { deviceId: 'device-1', serverTime: NOW, relay }
}

function heartbeatResult(overrides: Partial<HeartbeatResult> = {}): HeartbeatResult {
  return { known: true, serverTime: NOW, account: 'READY', relay: RELAY, pendingActions: [], ...overrides }
}

interface Harness {
  readonly registrar: DirectoryRegistrar
  readonly store: DirectoryStore
  readonly home: string
  readonly scheduler: ManualScheduler
  readonly calls: StubCalls
  readonly registerResults: Array<RegisterDeviceResult | Error>
  readonly heartbeatResults: Array<HeartbeatResult | Error>
  readonly relayFacts: DirectoryRelay[]
  readonly relayStops: number
  setSession(session: DirectorySession | null): void
  sessionReads(): number
}

async function harness(options: {
  addresses?: () => Promise<{ origins: Array<{ url: string, kind: 'lan' | 'public', stable: boolean }>, tlsFingerprint: string }>
  random?: () => number
  heartbeatIntervalMs?: number
  relayPublicKey?: string
  home?: string
  gatewayReady?: () => boolean
} = {}): Promise<Harness> {
  const home = options.home ?? await mkdtemp(join(tmpdir(), 'mauwork-registrar-'))
  roots.push(home)
  const store = new DirectoryStore(directoryStatePath(home), {
    now: () => NOW,
    deviceName: () => '书房电脑',
    createDeviceId: () => 'device-1',
  })
  const scheduler = new ManualScheduler()
  const stub = stubApi()
  const relayFacts: DirectoryRelay[] = []
  const state = {
    session: { token: 'at-1' } as DirectorySession | null,
    reads: 0,
    stops: 0,
  }
  const registrar = new DirectoryRegistrar({
    store,
    client: stub.api,
    session: async () => { state.reads += 1; return state.session },
    relayPublicKey: options.relayPublicKey ?? 'ed25519-spki',
    platform: 'win32',
    clientVersion: '0.8.16',
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 30_000,
    random: options.random ?? (() => 0.5),
    now: () => NOW,
    scheduler,
    addresses: options.addresses ?? (async () => ({
      origins: [{ url: 'https://192.168.1.23:3443', kind: 'lan' as const, stable: false }],
      tlsFingerprint: 'sha256:ab',
    })),
    ...options.gatewayReady === undefined ? {} : { gatewayReady: options.gatewayReady },
    onRelayFacts: (relay) => { relayFacts.push(relay) },
    onRelayStopped: () => { state.stops += 1 },
  })
  return {
    registrar,
    store,
    home,
    scheduler,
    calls: stub.calls,
    registerResults: stub.registerResults,
    heartbeatResults: stub.heartbeatResults,
    relayFacts,
    get relayStops() { return state.stops },
    setSession(session) { state.session = session },
    sessionReads() { return state.reads },
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('directory registrar', () => {
  it('waits for an account, registers, delivers the lease, and heartbeats', async () => {
    const test = await harness()
    test.setSession(null)
    await test.registrar.start()

    expect(test.registrar.status().phase).toBe('waiting-account')
    expect(test.scheduler.delays()).toEqual([15_000])
    expect(test.calls.register).toHaveLength(0)

    test.setSession({ token: 'at-1' })
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult())
    await test.registrar.refresh()

    expect(test.calls.register).toHaveLength(1)
    expect(test.calls.register[0]).toEqual({
      deviceId: 'device-1',
      name: '书房电脑',
      platform: 'win32',
      clientVersion: '0.8.16',
      origins: [{ url: 'https://192.168.1.23:3443', kind: 'lan', stable: false }],
      tlsFingerprint: 'sha256:ab',
      relayPublicKey: 'ed25519-spki',
    })
    expect(test.relayFacts).toEqual([RELAY])
    const stored = await test.store.load()
    expect(stored.relay).toEqual({ subdomain: RELAY.subdomain, publicUrl: RELAY.publicUrl, endpoint: RELAY.endpoint })
    expect(stored.lastRegisteredAt).toBe(NOW)
    expect(test.registrar.status()).toMatchObject({
      phase: 'relay-connecting',
      subdomain: RELAY.subdomain,
      publicUrl: RELAY.publicUrl,
    })
    expect(test.scheduler.delays()).toEqual([30_000])

    test.registrar.setRelayConnected(true)
    expect(test.registrar.status().phase).toBe('online')

    await test.scheduler.fire()
    await test.registrar.whenIdle()
    expect(test.calls.heartbeat).toHaveLength(1)
    expect(test.calls.heartbeat[0]?.deviceId).toBe('device-1')
    expect(test.registrar.status()).toMatchObject({ phase: 'online', lastHeartbeatAt: NOW })
    expect(test.scheduler.delays()).toEqual([30_000])
  })

  it('stays quiet while the local listener is down and registers when it returns', async () => {
    let ready = false
    const test = await harness({ gatewayReady: () => ready })
    test.registerResults.push(registerResult())
    await test.registrar.start()

    expect(test.calls.register).toHaveLength(0)
    expect(test.registrar.status()).toMatchObject({
      phase: 'waiting-gateway',
      reason: 'lan-listener-down',
      origins: [],
      tlsFingerprint: '',
      relayConnected: false,
    })
    expect(test.relayStops).toBe(1)
    expect(test.scheduler.delays()).toEqual([2_000])

    // The next gate check keeps waiting without suspending the relay again.
    await test.scheduler.fire()
    await test.registrar.whenIdle()
    expect(test.relayStops).toBe(1)
    expect(test.calls.register).toHaveLength(0)
    expect(test.scheduler.delays()).toEqual([2_000])

    ready = true
    await test.scheduler.fire()
    await test.registrar.whenIdle()
    expect(test.calls.register).toHaveLength(1)
    expect(test.calls.register[0]?.tlsFingerprint).toBe('sha256:ab')
    expect(test.registrar.status().phase).toBe('relay-connecting')
  })

  it('stops heartbeating when the listener disappears after going online', async () => {
    let ready = true
    const test = await harness({ gatewayReady: () => ready })
    test.registerResults.push(registerResult(), registerResult())
    await test.registrar.start()
    test.registrar.setRelayConnected(true)
    expect(test.registrar.status().phase).toBe('online')

    ready = false
    await test.scheduler.fire()
    await test.registrar.whenIdle()
    expect(test.calls.heartbeat).toHaveLength(0)
    expect(test.registrar.status()).toMatchObject({
      phase: 'waiting-gateway',
      origins: [],
      tlsFingerprint: '',
      relayConnected: false,
    })
    expect(test.relayStops).toBe(1)

    ready = true
    await test.scheduler.fire()
    await test.registrar.whenIdle()
    // A returning listener re-registers because the stored lease may have expired.
    expect(test.calls.register).toHaveLength(2)
    expect(test.calls.heartbeat).toHaveLength(0)
  })

  it('stays stopped after the backend removed the device', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult({ known: false, relay: undefined }))
    await test.registrar.start()
    await test.scheduler.fire()
    await test.registrar.whenIdle()

    expect(test.registrar.status().phase).toBe('removed')
    expect(test.relayStops).toBe(1)
    expect(test.scheduler.delays()).toEqual([])
    expect((await test.store.load()).removedFromAccount).toBe(true)
    await test.registrar.refresh()
    expect(test.calls.heartbeat).toHaveLength(1)
  })

  it('keeps a persisted removal across restarts without contacting the account', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult({ known: false, relay: undefined }))
    await test.registrar.start()
    await test.scheduler.fire()
    await test.registrar.whenIdle()
    const readsBefore = test.sessionReads()

    const restarted = await harness()
    await restarted.store.save({ ...(await restarted.store.load()), removedFromAccount: true })
    await restarted.registrar.start()

    expect(restarted.registrar.status().phase).toBe('removed')
    expect(restarted.relayStops).toBe(1)
    expect(restarted.sessionReads()).toBe(0)
    expect(readsBefore).toBeGreaterThan(0)
  })

  it('returns to waiting-account on a rejected token without backoff', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(new DirectoryRequestError('TOKEN_INVALID', 'expired', { httpStatus: 401 }))
    await test.registrar.start()
    await test.scheduler.fire()
    await test.registrar.whenIdle()

    expect(test.registrar.status()).toMatchObject({ phase: 'waiting-account', reason: 'unauthorized' })
    expect(test.scheduler.delays()).toEqual([15_000])
  })

  it('backs off 30, 60, 120, then 300 seconds and resets after a success', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(
      new DirectoryRequestError('NETWORK', 'offline'),
      new DirectoryRequestError('NETWORK', 'offline'),
      new DirectoryRequestError('NETWORK', 'offline'),
      new DirectoryRequestError('NETWORK', 'offline'),
      heartbeatResult(),
    )
    await test.registrar.start()
    // The first fired timer is the regular heartbeat; its failure starts backoff.
    expect(await test.scheduler.fire()).toBe(30_000)
    await test.registrar.whenIdle()
    const delays: number[] = []
    for (let attempt = 0; attempt < 4; attempt += 1) {
      delays.push(await test.scheduler.fire())
      await test.registrar.whenIdle()
    }
    expect(delays).toEqual([30_000, 60_000, 120_000, 300_000])
    // The fourth backoff timer delivers the recovered heartbeat.
    expect(test.registrar.status()).toMatchObject({ phase: 'relay-connecting', reason: null })
    expect(test.scheduler.delays()).toEqual([30_000])
  })

  it('stops reporting when the backend denies the account', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult({ account: 'denied' }))
    await test.registrar.start()
    await test.scheduler.fire()
    await test.registrar.whenIdle()

    expect(test.registrar.status()).toMatchObject({ phase: 'blocked', reason: 'account-denied' })
    expect(test.scheduler.delays()).toEqual([])
  })

  it('keeps reporting for the lower-case status the frozen dev contract uses', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult({ account: 'active' }))
    await test.registrar.start()
    await test.scheduler.fire()
    await test.registrar.whenIdle()

    expect(test.registrar.status()).toMatchObject({ phase: 'relay-connecting', reason: null })
    expect(test.scheduler.delays()).toEqual([30_000])
  })

  it('registers without addresses when collection fails', async () => {
    const test = await harness({
      addresses: async () => { throw new Error('no network information') },
    })
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult())
    await test.registrar.start()

    expect(test.calls.register[0]?.origins).toEqual([])
    expect(test.calls.register[0]?.tlsFingerprint).toBe('')
  })

  it('reflects relay disconnects and reconnects in the status', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    test.heartbeatResults.push(heartbeatResult())
    await test.registrar.start()
    test.registrar.setRelayConnected(true)
    expect(test.registrar.status().phase).toBe('online')

    test.registrar.setRelayConnected(false)
    expect(test.registrar.status()).toMatchObject({ phase: 'relay-connecting', relayConnected: false })
    test.registrar.setRelayConnected(true)
    expect(test.registrar.status().phase).toBe('online')
  })

  it('applies ±20% heartbeat jitter', async () => {
    const low = await harness({ random: () => 0 })
    low.registerResults.push(registerResult())
    await low.registrar.start()
    expect(low.scheduler.delays()).toEqual([24_000])

    const high = await harness({ random: () => 0.9999 })
    high.registerResults.push(registerResult())
    await high.registrar.start()
    expect(high.scheduler.delays()[0]).toBeGreaterThan(35_000)
    expect(high.scheduler.delays()[0]).toBeLessThanOrEqual(36_000)
  })

  it('re-registers after a restart changed the advertised relay key', async () => {
    const first = await harness()
    first.registerResults.push(registerResult())
    await first.registrar.start()
    first.registrar.stop()

    const restarted = await harness({ home: first.home, relayPublicKey: 'ed25519-rotated' })
    restarted.registerResults.push(registerResult())
    await restarted.registrar.start()

    expect(restarted.calls.register).toHaveLength(1)
    expect(restarted.calls.heartbeat).toHaveLength(0)
    expect((await restarted.store.load()).relayPublicKey).toBe('ed25519-rotated')
  })

  it('stops timers and requests after dispose', async () => {
    const test = await harness()
    test.registerResults.push(registerResult())
    await test.registrar.start()
    test.registrar.stop()

    expect(test.scheduler.delays()).toEqual([])
    const reads = test.sessionReads()
    await test.registrar.refresh()
    expect(test.sessionReads()).toBe(reads)
  })
})
