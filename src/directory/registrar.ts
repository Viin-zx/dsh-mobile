/**
 * Account-directory state machine: register this computer, keep it alive with
 * heartbeats, and tell the relay supervisor when the lease or account state
 * changes.
 *
 * This module owns no HTTP or CLI details; it composes the store, the directory
 * client, and the account session provider. The bearer token is read per tick
 * and never retained.
 */
import type {
  DeviceOrigin, DirectoryApi, DirectoryRelay, DirectorySession, HeartbeatResult, RegisterDeviceResult,
} from './directory-client.js'
import { DirectoryRequestError } from './directory-client.js'
import type { DirectoryState, DirectoryStore } from './store.js'

/**
 * Backend account states that may keep reporting. Production reports `READY`;
 * `active` is what the frozen dev contract in the plan uses.
 */
const USABLE_ACCOUNT_STATUSES = new Set(['active', 'READY'])

/**
 * Phases documented in the plan, plus `blocked` for an inactive backend account
 * and `waiting-gateway` while the local listener cannot accept connections.
 */
export type DirectoryPhase =
  | 'disabled'
  | 'waiting-account'
  | 'waiting-gateway'
  | 'registering'
  | 'relay-connecting'
  | 'online'
  | 'backoff'
  | 'removed'
  | 'blocked'

/** Snapshot the settings page renders. */
export interface DirectoryStatus {
  readonly phase: DirectoryPhase
  /** Machine-readable cause for the current phase, when one applies. */
  readonly reason: string | null
  readonly deviceId: string
  /** Name the backend currently shows for this computer. */
  readonly deviceName: string
  readonly subdomain: string
  /** Relay origin from the last accepted response, or `''` before the first registration. */
  readonly publicUrl: string
  readonly relayConnected: boolean
  /** Origins reported by the last tick; empty when the listener has no address. */
  readonly origins: readonly DeviceOrigin[]
  /** SHA-256 of the listener leaf reported with the last tick, lowercase without colons. */
  readonly tlsFingerprint: string
  /** Wall-clock time of the last accepted heartbeat. */
  readonly lastHeartbeatAt: number | null
  /** Wall-clock time of the next retry while in `backoff`. */
  readonly retryAt: number | null
}

/** Timer seam so tests can drive the state machine without real clocks. */
export interface DirectoryScheduler {
  /** Schedule one callback. */
  set(callback: () => void, delayMs: number): unknown
  /** Cancel one scheduled callback. */
  clear(handle: unknown): void
}

/** Addresses and certificate fingerprint reported with every register/heartbeat. */
export interface DirectoryAddressReport {
  readonly origins: readonly DeviceOrigin[]
  readonly tlsFingerprint: string
}

/** Options for {@link DirectoryRegistrar}. */
export interface DirectoryRegistrarOptions {
  readonly store: DirectoryStore
  readonly client: DirectoryApi
  /** Reads the Host account session; null means signed out. */
  readonly session: () => Promise<DirectorySession | null>
  /** Ed25519 SPKI advertised as this computer's relay key. */
  readonly relayPublicKey: string
  /** Backend platform value: win32, darwin, or linux. */
  readonly platform: string
  /** Installed plugin version reported to the backend. */
  readonly clientVersion: string
  /** Heartbeat period before jitter. */
  readonly heartbeatIntervalMs: number
  /** Collects LAN/relay origins; failures are treated as "no addresses". */
  readonly addresses?: () => Promise<DirectoryAddressReport>
  /**
   * Reports whether the local listener can accept connections.
   *
   * While it returns `false` the registrar keeps the relay suspended and sends
   * no register or heartbeat, so the account directory never advertises this
   * computer with a missing listener address or certificate fingerprint.
   */
  readonly gatewayReady?: () => boolean
  /** Optional override for a stored device name. */
  readonly deviceName?: string
  /** Clock, injectable for tests. */
  readonly now?: () => number
  /** Jitter source in [0, 1); injectable for tests. */
  readonly random?: () => number
  readonly scheduler?: DirectoryScheduler
  /** Called with every fresh lease so the tunnel can (re)connect. */
  readonly onRelayFacts?: (relay: DirectoryRelay, deviceId: string) => void | Promise<void>
  /** Called when the backend no longer knows this device. */
  readonly onRelayStopped?: () => void | Promise<void>
  /** Called with the backend clock from every accepted response so ticket checks can correct local skew. */
  readonly onServerTime?: (serverTime: number) => void
  /** Diagnostics sink for local delivery failures; never receives credentials. */
  readonly onError?: (error: unknown, context: string) => void
}

const ACCOUNT_RECHECK_MS = 15_000
const GATEWAY_RECHECK_MS = 2_000

/**
 * Retry delay for one consecutive failure.
 * @param attempt - zero-based failure number.
 * @returns the delay, capped at five minutes.
 */
function backoffDelay(attempt: number): number {
  if (attempt <= 0) return 30_000
  if (attempt === 1) return 60_000
  if (attempt === 2) return 120_000
  return 300_000
}
const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux'])
const MIN_HEARTBEAT_MS = 5_000

const systemScheduler: DirectoryScheduler = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) },
}

/**
 * Drive register → heartbeat → relay-connecting → online for one installation.
 *
 * Every transition is a complete snapshot; failed requests never leave the
 * previous phase silently in place.
 */
export class DirectoryRegistrar {
  private readonly options: DirectoryRegistrarOptions
  private readonly scheduler: DirectoryScheduler
  private readonly now: () => number
  private state: DirectoryState | undefined
  private phase: DirectoryPhase = 'waiting-account'
  private reason: string | null = null
  private relayConnected = false
  private lastHeartbeatAt: number | null = null
  private retryAt: number | null = null
  private backoffIndex = 0
  private timer: unknown
  private inFlight: Promise<void> | undefined
  private stopped = false
  private deviceName: string | undefined
  private needsRegistration = false
  private lastAddresses: DirectoryAddressReport = { origins: [], tlsFingerprint: '' }
  private readonly lifetime = new AbortController()

  /** @param options - store, client, account session, and relay delivery hooks. */
  constructor(options: DirectoryRegistrarOptions) {
    if (!SUPPORTED_PLATFORMS.has(options.platform)) {
      throw new TypeError(`directory registration is unsupported on ${options.platform}`)
    }
    if (!Number.isSafeInteger(options.heartbeatIntervalMs) || options.heartbeatIntervalMs < MIN_HEARTBEAT_MS) {
      throw new TypeError(`heartbeatIntervalMs must be at least ${MIN_HEARTBEAT_MS}`)
    }
    this.options = options
    this.scheduler = options.scheduler ?? systemScheduler
    this.now = options.now ?? Date.now
    this.deviceName = options.deviceName
  }

  /**
   * Load persisted state and run the first registration or heartbeat.
   *
   * A device the backend previously removed stays stopped until the operator
   * re-adds it.
   */
  async start(): Promise<void> {
    this.state = await this.options.store.load()
    if (this.state.removedFromAccount) {
      this.setPhase('removed', 'removed-from-account')
      await this.stopRelay()
      return
    }
    await this.refresh()
  }

  /** Re-read the account and immediately retry; used when sign-in state changes. */
  refresh(): Promise<void> {
    return this.runTick()
  }

  /**
   * Rename this computer and publish the new name with a full registration.
   *
   * @param name - display name already validated by the management route.
   * @throws TypeError when the name is empty, over 64 characters, or contains control characters.
   */
  async rename(name: string): Promise<void> {
    const normalized = name.trim()
    if (normalized.length === 0 || normalized.length > 64 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
      throw new TypeError('device name must be 1-64 characters without control characters')
    }
    const state = this.state
    if (state !== undefined) await this.persist({ ...state, deviceName: normalized })
    this.deviceName = normalized
    this.needsRegistration = true
    await this.refresh()
  }

  /** Clear a previous removal and register again without restarting the plugin. */
  async reAdd(): Promise<void> {
    const state = this.state
    if (state === undefined || this.stopped) return
    if (state.removedFromAccount) await this.persist({ ...state, removedFromAccount: false })
    this.needsRegistration = true
    await this.refresh()
  }

  /**
   * Remove this computer from the account directory and stop the relay.
   *
   * The local removal is recorded even when the backend call fails, so a
   * signed-out or offline computer never keeps advertising itself.
   */
  async leaveAccount(): Promise<void> {
    const state = this.state
    if (state === undefined) return
    // Let a heartbeat already in flight finish against the pre-removal state,
    // then drop the timer it scheduled so it cannot overwrite the removal.
    this.clearTimer()
    await this.whenIdle()
    this.clearTimer()
    let session: DirectorySession | null = null
    try {
      session = await this.options.session()
    } catch (error) {
      this.options.onError?.(error, 'session')
    }
    if (session !== null) {
      try {
        await this.options.client.remove(session, state.deviceId, this.lifetime.signal)
      } catch (error) {
        this.options.onError?.(error, 'leave')
      }
    }
    await this.persist({ ...state, removedFromAccount: true })
    this.relayConnected = false
    this.setPhase('removed', 'removed-from-account')
    await this.stopRelay()
  }

  /** Report the relay supervisor's connection state. */
  setRelayConnected(connected: boolean): void {
    this.relayConnected = connected
    if (this.phase === 'online' && !connected) {
      this.setPhase('relay-connecting')
      return
    }
    if (this.phase === 'relay-connecting' && connected) this.setPhase('online')
  }

  /** Cancel timers and any in-flight request. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.clearTimer()
    this.lifetime.abort(new Error('directory registrar stopped'))
  }

  /** Resolve once the current tick finishes; exposed for deterministic tests. */
  whenIdle(): Promise<void> {
    return this.inFlight ?? Promise.resolve()
  }

  /** Current snapshot, safe to publish without any credential. */
  status(): DirectoryStatus {
    return Object.freeze({
      phase: this.phase,
      reason: this.reason,
      deviceId: this.state?.deviceId ?? '',
      deviceName: this.deviceName ?? this.state?.deviceName ?? '',
      subdomain: this.state?.relay.subdomain ?? '',
      publicUrl: this.state?.relay.publicUrl ?? '',
      relayConnected: this.relayConnected,
      origins: this.lastAddresses.origins,
      tlsFingerprint: this.lastAddresses.tlsFingerprint,
      lastHeartbeatAt: this.lastHeartbeatAt,
      retryAt: this.retryAt,
    })
  }

  private runTick(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.inFlight !== undefined) return this.inFlight
    const tick = this.tick().catch((error: unknown) => {
      this.options.onError?.(error, 'tick')
    }).finally(() => {
      this.inFlight = undefined
    })
    this.inFlight = tick
    return tick
  }

  private async tick(): Promise<void> {
    this.clearTimer()
    const state = this.state
    if (state === undefined || this.stopped) return
    if (state.removedFromAccount) {
      this.setPhase('removed', 'removed-from-account')
      await this.stopRelay()
      return
    }
    let session: DirectorySession | null
    try {
      session = await this.options.session()
    } catch (error) {
      this.options.onError?.(error, 'session')
      session = null
    }
    if (session === null) {
      this.setPhase('waiting-account')
      this.schedule(ACCOUNT_RECHECK_MS)
      return
    }
    if (this.options.gatewayReady?.() === false) {
      await this.waitForGateway()
      return
    }
    const addresses = await this.collectAddresses()
    if (this.stopped) return
    // A replaced credential record changes the advertised key, and a rename is
    // carried only by register; heartbeats cannot put the backend back in step.
    if (this.needsRegistration || state.relay.subdomain === ''
      || state.relayPublicKey !== this.options.relayPublicKey) {
      await this.register(session, addresses)
      return
    }
    await this.beat(session, addresses)
  }

  private async register(session: DirectorySession, addresses: DirectoryAddressReport): Promise<void> {
    this.setPhase('registering')
    const state = this.state
    if (state === undefined) return
    const name = this.deviceName ?? state.deviceName
    let result: RegisterDeviceResult
    try {
      result = await this.options.client.register(session, {
        deviceId: state.deviceId,
        name,
        platform: this.options.platform,
        clientVersion: this.options.clientVersion,
        origins: addresses.origins,
        tlsFingerprint: addresses.tlsFingerprint,
        relayPublicKey: this.options.relayPublicKey,
      }, this.lifetime.signal)
    } catch (error) {
      this.handleFailure(error)
      return
    }
    if (this.stopped) return
    this.options.onServerTime?.(result.serverTime)
    await this.persist({
      ...state,
      deviceName: name,
      relay: relayOf(result.relay),
      relayPublicKey: this.options.relayPublicKey,
      lastRegisteredAt: result.serverTime,
    })
    this.needsRegistration = false
    this.backoffIndex = 0
    await this.deliverRelay(result.relay)
    this.setPhase(this.relayConnected ? 'online' : 'relay-connecting')
    this.schedule(this.heartbeatDelay())
  }

  private async beat(session: DirectorySession, addresses: DirectoryAddressReport): Promise<void> {
    const state = this.state
    if (state === undefined) return
    let result: HeartbeatResult
    try {
      result = await this.options.client.heartbeat(session, {
        deviceId: state.deviceId,
        origins: addresses.origins,
        clientVersion: this.options.clientVersion,
        tlsFingerprint: addresses.tlsFingerprint,
      }, this.lifetime.signal)
    } catch (error) {
      this.handleFailure(error)
      return
    }
    if (this.stopped) return
    this.options.onServerTime?.(result.serverTime)
    if (!result.known) {
      await this.persist({ ...state, removedFromAccount: true })
      this.relayConnected = false
      this.setPhase('removed', 'removed-from-account')
      this.clearTimer()
      await this.stopRelay()
      return
    }
    if (result.account !== undefined && !USABLE_ACCOUNT_STATUSES.has(result.account)) {
      this.setPhase('blocked', `account-${result.account}`)
      this.clearTimer()
      return
    }
    this.lastHeartbeatAt = this.now()
    await this.persist({
      ...state,
      lastRegisteredAt: result.serverTime,
      ...result.relay === undefined ? {} : { relay: relayOf(result.relay) },
    })
    this.backoffIndex = 0
    if (result.relay !== undefined) await this.deliverRelay(result.relay)
    this.setPhase(this.relayConnected ? 'online' : 'relay-connecting')
    this.schedule(this.heartbeatDelay())
  }

  private async collectAddresses(): Promise<DirectoryAddressReport> {
    const empty: DirectoryAddressReport = { origins: [], tlsFingerprint: '' }
    try {
      this.lastAddresses = await this.options.addresses?.() ?? empty
    } catch (error) {
      this.options.onError?.(error, 'addresses')
      this.lastAddresses = empty
    }
    return this.lastAddresses
  }

  /**
   * Pause reporting while the local listener is absent.
   *
   * The relay targets the same listener, so it is suspended rather than left
   * bonding a tunnel to nothing; a full registration follows once the listener
   * returns because the stored lease may have expired meanwhile.
   */
  private async waitForGateway(): Promise<void> {
    const entering = this.phase !== 'waiting-gateway'
    this.lastAddresses = { origins: [], tlsFingerprint: '' }
    this.relayConnected = false
    this.needsRegistration = true
    this.setPhase('waiting-gateway', 'lan-listener-down')
    if (entering) await this.stopRelay()
    this.schedule(GATEWAY_RECHECK_MS)
  }

  private async deliverRelay(relay: DirectoryRelay): Promise<void> {
    const deviceId = this.state?.deviceId
    if (deviceId === undefined) return
    try {
      await this.options.onRelayFacts?.(relay, deviceId)
    } catch (error) {
      this.options.onError?.(error, 'relay')
    }
  }

  private async stopRelay(): Promise<void> {
    try {
      await this.options.onRelayStopped?.()
    } catch (error) {
      this.options.onError?.(error, 'relay-stop')
    }
  }

  private async persist(state: DirectoryState): Promise<void> {
    this.state = state
    try {
      await this.options.store.save(state)
    } catch (error) {
      // A read-only home must not stop heartbeats; the in-memory state wins
      // until the file becomes writable again.
      this.options.onError?.(error, 'store')
    }
  }

  private handleFailure(error: unknown): void {
    if (this.stopped) return
    const failure = error instanceof DirectoryRequestError ? error : undefined
    if (failure?.options.httpStatus === 401 || failure?.code === 'TOKEN_INVALID') {
      this.setPhase('waiting-account', 'unauthorized')
      this.schedule(ACCOUNT_RECHECK_MS)
      return
    }
    if (failure?.options.httpStatus === 403) {
      this.setPhase('blocked', 'account-inactive')
      this.clearTimer()
      return
    }
    const delay = backoffDelay(this.backoffIndex)
    this.backoffIndex += 1
    this.retryAt = this.now() + delay
    this.setPhase('backoff', failure?.code ?? 'network')
    this.schedule(delay)
  }

  private heartbeatDelay(): number {
    const jitter = (this.options.random ?? Math.random)() * 0.4 - 0.2
    return Math.max(MIN_HEARTBEAT_MS, Math.round(this.options.heartbeatIntervalMs * (1 + jitter)))
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return
    this.clearTimer()
    this.timer = this.scheduler.set(() => {
      this.timer = undefined
      void this.runTick()
    }, delayMs)
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    this.scheduler.clear(this.timer)
    this.timer = undefined
  }

  private setPhase(phase: DirectoryPhase, reason: string | null = null): void {
    this.phase = phase
    this.reason = reason
    if (phase !== 'backoff') this.retryAt = null
  }
}

function relayOf(relay: DirectoryRelay): DirectoryState['relay'] {
  return Object.freeze({
    subdomain: relay.subdomain,
    publicUrl: relay.publicUrl,
    endpoint: relay.endpoint,
  })
}
