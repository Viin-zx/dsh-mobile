/**
 * Assemble the account directory for one plugin instance: stored state, HTTP
 * client, relay key, state machine, and the account-state subscription.
 *
 * Startup never blocks on the network: {@link DirectoryRuntime.ready} settles
 * after the first attempt, successful or not, and every later retry is owned by
 * the registrar's backoff schedule.
 */
import { dirname, join } from 'node:path'
import { FrpcSupervisor } from '../relay/frpc-supervisor.js'
import { ApprovalQueue, type ApprovalOutcome } from './approvals.js'
import type { ResolvedDirectoryConfig } from './config.js'
import { machineDeviceId, type MachineIdentitySeams } from './device-identity.js'
import { DirectoryClient, DirectoryRequestError, type DirectoryRelay } from './directory-client.js'
import { resolveHostAccount, resolveHostCredentials } from './host-seams.js'
import { KnownPhoneStore } from './known-phones.js'
import { NonceStore } from './nonce-store.js'
import { createAddressReporter, relayOrigin } from './origins.js'
import { PairKeyCache } from './pair-key.js'
import type { ApprovalDecision, RedeemDecision } from './redeem.js'
import { Redeemer } from './redeem.js'
import { DirectoryRegistrar, type DirectoryStatus } from './registrar.js'
import { resolveRelayKey } from './relay-key.js'
import { DirectoryStore } from './store.js'

/** Source of optional Host services; `ctx` satisfies it. */
export interface DirectoryServices {
  get(name: string): unknown
}

/** Minimal logger so tests do not need a Cordis context. */
export interface DirectoryLog {
  info(message: string): void
  warn(message: string): void
}

/** Listener facts for the addresses and fingerprint reported to the backend. */
export interface DirectoryGatewayOptions {
  /** HTTPS port of the LAN listener, or `undefined` while it is not listening. */
  readonly lanPort: () => number | undefined
  /** PEM leaf path of the listener, or `undefined` when TLS is disabled. */
  readonly certFile: () => string | undefined
  /**
   * Whether the listener exists and can serve pinned-TLS connections.
   *
   * While this is `false` the directory stays quiet instead of registering an
   * address that phones cannot verify; omitting it keeps reporting ungated.
   */
  readonly ready?: () => boolean
  /**
   * Issues one device credential through the gateway's pairing write path.
   *
   * Present only while a LAN listener can accept phones; without it the
   * redeem endpoints never serve.
   */
  readonly issueDevice?: (phoneName: string) => Promise<{ readonly token: string; readonly deviceId: string }>
  /** Reports whether a gateway device still exists, re-arming approval after removal. */
  readonly deviceActive?: (gatewayDeviceId: string) => boolean
  /** Accepts the relay public origin on the LAN listener after registration. */
  readonly acceptRelayOrigin?: (origin: string) => void
}

/** Phone-facing pairing endpoints served on the LAN and relay listener. */
export interface DirectoryPairing {
  /**
   * Exchange a backend ticket for a credential or a pending approval.
   *
   * @param body - parsed JSON body from the phone.
   * @param origin - exact Origin the phone reached this computer through.
   */
  redeem(body: unknown, origin: string): Promise<RedeemDecision>
  /**
   * Poll one approval by id.
   *
   * @param approvalId - id returned by {@link redeem}.
   */
  approvalStatus(approvalId: unknown): ApprovalOutcome | undefined
}

/** One phone waiting for an operator decision, as the settings page renders it. */
export interface DirectoryApprovalView {
  readonly id: string
  readonly phoneDeviceId: string
  readonly phoneName: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** Relay process settings; omitted when this installation ships no frpc. */
export interface DirectoryRelayOptions {
  /** Absolute path of the bundled frpc executable. */
  readonly frpcBinary: string
  /** Executable plus fixed prefix arguments; defaults to `[frpcBinary]`. */
  readonly command?: readonly [string, ...string[]]
  /** Current local gateway target, or `undefined` while it is not listening. */
  readonly localTarget: () => { readonly host: string; readonly port: number } | undefined
}

/** Options for {@link startDirectoryRuntime}. */
export interface DirectoryRuntimeOptions {
  /** Absolute `state.json` path; `directory.json` is written beside it. */
  readonly stateFile: string
  readonly config: ResolvedDirectoryConfig
  /** Installed plugin version reported to the backend. */
  readonly clientVersion: string
  readonly platform: NodeJS.Platform
  readonly logger: DirectoryLog
  /** Gateway facts; without them registrations carry no origins or fingerprint. */
  readonly gateway?: DirectoryGatewayOptions
  /** Machine-identity reading seams; tests avoid the host commands. */
  readonly machineIdentity?: MachineIdentitySeams
  /** Relay process settings; without them the directory registers but stays unconnected. */
  readonly relay?: DirectoryRelayOptions
}

/** Live directory handle for the settings page and plugin teardown. */
export interface DirectoryRuntime {
  /** Settles after the first registration or heartbeat attempt. */
  readonly ready: Promise<void>
  /** Whether a phone needs an explicit desktop approval before it is issued a credential. */
  readonly requireApproval: boolean
  /** Current snapshot, safe to publish without any credential. */
  status(): DirectoryStatus
  /** Pending phone approvals, oldest first. */
  approvals(): readonly DirectoryApprovalView[]
  /** Phone-facing pairing, or `undefined` when this host has no LAN listener. */
  pairing(): DirectoryPairing | undefined
  /**
   * Apply an operator decision; allowing issues the credential immediately.
   *
   * @param approvalId - pending approval id.
   * @param allow - operator decision.
   */
  decide(approvalId: unknown, allow: boolean): Promise<ApprovalDecision>
  /**
   * Rename this computer and re-register.
   *
   * @param name - display name validated by the management route.
   */
  rename(name: string): Promise<void>
  /** Clear the removed state and register again. */
  reAdd(): Promise<void>
  /** Remove this computer from the account directory and stop the relay. */
  leaveAccount(): Promise<void>
  /** Retry now, for example after the operator re-added this computer. */
  refresh(): Promise<void>
  /** Stop timers, cancel in-flight work, and end the account subscription. */
  stop(): Promise<void>
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Start the account directory when the Host provides both account and
 * credential seams.
 *
 * @param services - optional Host services, normally the plugin context.
 * @param options - state location, validated settings, and diagnostics.
 * @returns the live runtime, or `undefined` when this host cannot run it.
 */
export async function startDirectoryRuntime(
  services: DirectoryServices,
  options: DirectoryRuntimeOptions,
): Promise<DirectoryRuntime | undefined> {
  const account = resolveHostAccount(services.get('mioAccount'))
  if (account === undefined) {
    options.logger.info('account service is unavailable; the account directory stays idle')
    return undefined
  }
  const credentials = resolveHostCredentials(services.get('credentials'))
  const relayKey = await resolveRelayKey(credentials, {
    onPersistenceError: error => options.logger.warn(`relay key could not be stored: ${describeError(error)}`),
  })
  if (!relayKey.persisted) {
    options.logger.warn('relay key is process-local; it will change on the next restart')
  }
  let client: DirectoryClient
  try {
    client = new DirectoryClient({ baseUrl: account.getBusinessBaseUrl() })
  } catch (error) {
    options.logger.warn(`account directory is disabled: ${describeError(error)}`)
    return undefined
  }
  const stateDirectory = dirname(options.stateFile)
  const store = new DirectoryStore(join(stateDirectory, 'directory.json'), {
    createDeviceId: () => machineDeviceId(options.platform, stateDirectory, options.machineIdentity),
  })
  let registrar: DirectoryRegistrar | undefined
  let clockOffsetMs = 0
  const addresses = options.gateway === undefined ? undefined : createAddressReporter({
    lanPort: options.gateway.lanPort,
    certFile: options.gateway.certFile,
    relayPublicUrl: () => registrar?.status().publicUrl ?? '',
  })
  const relayDirectory = join(dirname(options.stateFile), 'relay')
  const supervisor = options.relay === undefined ? undefined : new FrpcSupervisor({
    command: options.relay.command ?? [options.relay.frpcBinary],
    configPath: join(relayDirectory, 'frpc.toml'),
    logFile: join(relayDirectory, 'frpc.log'),
    localTarget: options.relay.localTarget,
    onConnected: connected => {
      options.logger.info(`relay connection is ${connected ? 'up' : 'down'}`)
      registrar?.setRelayConnected(connected)
    },
    onError: (error, context) => options.logger.warn(`relay ${context}: ${describeError(error)}`),
  })
  // The token is account-scoped and stays in memory for the session it was
  // issued to; a replaced session (sign-in, refresh, account switch) refetches.
  let relayToken: { readonly sessionToken: string, readonly token: string | undefined } | undefined
  const relayAuthToken = async (): Promise<string | undefined> => {
    if (supervisor === undefined) return undefined
    let session: { readonly token: string } | null
    try {
      session = await account.getBusinessSession()
    } catch (error) {
      options.logger.warn(`relay token: ${describeError(error)}`)
      return undefined
    }
    if (session === null) return undefined
    if (relayToken?.sessionToken === session.token) return relayToken.token
    try {
      const token = await client.relayEndpointToken({ token: session.token })
      relayToken = { sessionToken: session.token, token }
      return token
    } catch (error) {
      // A backend that disables relay token authentication documents 404 here.
      if (error instanceof DirectoryRequestError && error.options.httpStatus === 404) {
        relayToken = { sessionToken: session.token, token: undefined }
        return undefined
      }
      options.logger.warn(`relay token: ${describeError(error)}`)
      return undefined
    }
  }
  try {
    registrar = new DirectoryRegistrar({
      store,
      client,
      session: async () => {
        const session = await account.getBusinessSession()
        return session === null ? null : { token: session.token }
      },
      relayPublicKey: relayKey.publicKey,
      platform: options.platform,
      clientVersion: options.clientVersion,
      heartbeatIntervalMs: options.config.heartbeatIntervalMs,
      ...addresses === undefined ? {} : { addresses },
      ...options.gateway?.ready === undefined ? {} : { gatewayReady: options.gateway.ready },
      ...options.config.deviceName === undefined ? {} : { deviceName: options.config.deviceName },
      onServerTime: serverTime => { clockOffsetMs = serverTime - Date.now() },
      onError: (error, context) => options.logger.warn(`directory ${context}: ${describeError(error)}`),
      onRelayFacts: async (relay: DirectoryRelay, deviceId: string) => {
        const accepted = relayOrigin(relay.publicUrl)
        if (accepted !== undefined) options.gateway?.acceptRelayOrigin?.(accepted.url)
        if (supervisor === undefined) return
        const token = relay.authToken ?? await relayAuthToken()
        return supervisor.update(token === undefined ? relay : { ...relay, authToken: token }, deviceId)
      },
      ...supervisor === undefined ? {} : { onRelayStopped: () => supervisor.suspend() },
    })
  } catch (error) {
    options.logger.warn(`account directory is disabled: ${describeError(error)}`)
    return undefined
  }
  const approvals = new ApprovalQueue({ timeoutMs: options.config.approvalTimeoutMs })
  const issueDevice = options.gateway?.issueDevice
  const deviceActive = options.gateway?.deviceActive
  const knownPhones = new KnownPhoneStore(join(dirname(options.stateFile), 'directory-phones.json'))
  const redeemer = issueDevice === undefined ? undefined : new Redeemer({
    keys: new PairKeyCache({ baseUrl: account.getBusinessBaseUrl() }),
    nonces: new NonceStore(join(dirname(options.stateFile), 'directory-nonces.json')),
    approvals,
    knownPhones,
    ...deviceActive === undefined ? {} : { deviceActive },
    requireApproval: () => options.config.requireApproval,
    hostDeviceId: () => {
      const deviceId = registrar?.status().deviceId ?? ''
      return deviceId === '' ? undefined : deviceId
    },
    accountUserId: async () => (await account.getBusinessSession())?.userId,
    now: () => Date.now() + clockOffsetMs,
    issueDevice: async (phoneName, origin) => {
      const issued = await issueDevice(phoneName)
      return { token: issued.token, deviceId: issued.deviceId, origin, host: new URL(origin).host }
    },
    onRejected: reason => options.logger.info(`redeem rejected: ${reason}`),
    onError: (error, context) => options.logger.warn(`known phone ${context}: ${describeError(error)}`),
  })
  const lifetime = new AbortController()
  const watching = (async () => {
    try {
      for await (const snapshot of account.watch(lifetime.signal)) {
        if (lifetime.signal.aborted) return
        options.logger.info(`account state changed to ${snapshot.status}`)
        void registrar.refresh()
      }
    } catch (error) {
      if (!lifetime.signal.aborted) options.logger.warn(`account watch stopped: ${describeError(error)}`)
    }
  })()
  const ready = registrar.start().catch((error: unknown) => {
    options.logger.warn(`directory start: ${describeError(error)}`)
  })
  // A stored lease outlives the LAN listener, so a listener that started before
  // this runtime would otherwise not accept the relay Origin until the next
  // registration response.
  void ready.then(() => {
    const stored = relayOrigin(registrar.status().publicUrl)
    if (stored !== undefined) options.gateway?.acceptRelayOrigin?.(stored.url)
  })
  return {
    ready,
    requireApproval: options.config.requireApproval,
    status: () => registrar.status(),
    approvals: () => approvals.pending().map(({ id, phoneDeviceId, phoneName, createdAt, expiresAt }) => ({
      id, phoneDeviceId, phoneName, createdAt, expiresAt,
    })),
    pairing: () => redeemer === undefined ? undefined : {
      redeem: (body, origin) => redeemer.redeem(body, origin),
      approvalStatus: approvalId => redeemer.approvalStatus(approvalId),
    },
    decide: async (approvalId, allow) => redeemer === undefined ? 'missing' : redeemer.decide(approvalId, allow),
    rename: name => registrar.rename(name),
    reAdd: () => registrar.reAdd(),
    leaveAccount: () => registrar.leaveAccount(),
    refresh: () => registrar.refresh(),
    async stop() {
      lifetime.abort()
      registrar.stop()
      await supervisor?.stop()
      await watching
    },
  }
}
